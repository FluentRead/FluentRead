/**
 * @file src/features/video-subtitle/content/platformMediaDiscovery.ts
 * 文件职责：负责非 YouTube/X 平台字幕运行时的视频选择、原生字幕节点发现、TextTrack 选择与会议字幕自动开启按钮所有权管理。
 * 主要内容：兼容开放 Shadow DOM 的轻量优先查询；B 站排除推荐预览播放器并保留最近播放课程视频；按语言优先级选择原文与目标人工 TextTrack；在会议关闭或卸载时按关闭标签正则安全恢复自动点击过的原生按钮。
 * 模块边界：不操作译文浮层、配置存储或翻译缓存；仅通过注入的 DOM、平台与回调端口返回当前选中的视频、字幕节点与轨道。
 */
import {hasSelectorDeep, querySelectorAllDeep} from '@/src/shared/dom/shadowQuery';
import {queryLightThenDeep as queryPlatformLightThenDeep} from './platformCaptionLifecycle';
import {
    captionLanguageMatch,
    chooseTargetHumanCaptionTrack,
    findCaptionEnableButton,
    findTeamsCaptionMenuStep,
    PLATFORM_CAPTION_SELECTORS,
    type CaptionPlatform,
} from './platforms';
import type {VideoCoursePlatform} from '@/src/core/config/videoCourse';

export const CAPTION_DISABLE_LABEL = /^(?:(?:turn off|hide|disable)\s+(?:closed\s+|live\s+)?(?:captions|subtitles)|(?:关闭|隐藏|關閉|隱藏)(?:实时|即時|隐藏式|隱藏式)?字幕|(?:ライブ)?字幕を(?:オフにする|オフ|無効にする|非表示にする|非表示)|(?:실시간\s*)?자막\s*(?:끄기|숨기기)|(?:d[ée]sactiver|masquer)\s+les\s+sous-titres(?:\s+en\s+direct)?|(?:live[- ]?)?untertitel\s+(?:deaktivieren|ausschalten|ausblenden)|(?:desactivar|ocultar)\s+(?:los\s+)?subt[ií]tulos(?:\s+en\s+(?:directo|vivo))?|(?:desativar|ocultar)\s+(?:as\s+)?legendas(?:\s+ao\s+vivo)?)/i;

const queryLightThenDeep = <T extends Element>(root: ParentNode, selector: string): T[] =>
    queryPlatformLightThenDeep<T>(root, selector, querySelectorAllDeep);

export interface PlatformVideoSelection {
    video: HTMLVideoElement;
    bounds: DOMRect;
    paused: boolean;
    area: number;
}

/** 从文档与开放 Shadow DOM 中挑选当前应绑定的主视频节点。 */
export function selectPlatformVideo(
    document: Document,
    course: VideoCoursePlatform | 'coursera' | null,
    lastPlayedVideo: HTMLVideoElement | null,
): PlatformVideoSelection | null {
    let selected: PlatformVideoSelection | null = null;
    const mainBilibiliPlayer = course === 'bilibili' ? document.querySelector('#bilibili-player') : null;
    for (const node of queryLightThenDeep<HTMLVideoElement>(document, 'video')) {
        if (course === 'bilibili' && (node.closest('.v-recommend-inline-player') || (mainBilibiliPlayer && !mainBilibiliPlayer.contains(node)))) continue;
        const bounds = node.getBoundingClientRect();
        if (!(bounds.width > 0 && bounds.height > 0) || node.closest('[hidden], [aria-hidden="true"]')) continue;
        if (course && node === lastPlayedVideo) return {video: node, bounds, paused: node.paused, area: bounds.width * bounds.height};
        const paused = node.paused, area = bounds.width * bounds.height;
        if (!selected || Number(paused) < Number(selected.paused) || (paused === selected.paused && area > selected.area)) {
            selected = {video: node, bounds, paused, area};
        }
    }
    return selected;
}

/** 解析当前播放器作用域内可见且去重的原生字幕节点。 */
export function findPlatformNativeCaptionNodes(
    document: Document,
    platform: CaptionPlatform,
    meeting: boolean,
    course: VideoCoursePlatform | 'coursera' | null,
    video: HTMLVideoElement | null,
    matchedPlayer: HTMLElement | null,
): HTMLElement[] {
    let root: ParentNode = course && matchedPlayer ? matchedPlayer : document;
    if (!meeting && !course) {
        if (matchedPlayer && hasSelectorDeep(matchedPlayer, PLATFORM_CAPTION_SELECTORS[platform])) {
            root = matchedPlayer;
        } else {
            let parent: ParentNode | null = video?.parentElement || (video?.getRootNode() as ParentNode | null);
            if (!parent) return [];
            while (parent instanceof Element && parent.parentElement && parent !== document.body
                && !hasSelectorDeep(parent, PLATFORM_CAPTION_SELECTORS[platform])
                && queryLightThenDeep(parent.parentElement, 'video').length === 1) {
                parent = parent.parentElement;
            }
            if (parent instanceof Element && !hasSelectorDeep(parent, PLATFORM_CAPTION_SELECTORS[platform])) {
                const rootNode = parent.getRootNode();
                if (rootNode !== document && 'host' in rootNode) parent = (rootNode as ShadowRoot).host;
            }
            root = parent;
        }
    }
    const candidates = queryLightThenDeep<HTMLElement>(root, PLATFORM_CAPTION_SELECTORS[platform]);
    return candidates.filter(node => !node.closest('#fluent-read-platform-captions, #fluent-read-platform-controls, #fluent-read-course-controls, [hidden], [aria-hidden="true"]')
        && !candidates.some(other => other !== node && node.contains(other)));
}

export interface PlatformTrackResolution {
    sourceTrack: TextTrack | null;
    targetTrack: TextTrack | null;
}

/** 选择当前视频的原文轨道与目标语言人工轨道（仅解析，不修改 mode）。 */
export function resolvePlatformTracks(
    video: HTMLVideoElement,
    previousSource: TextTrack | null,
    previousTarget: TextTrack | null,
    targetLanguage: string,
    preferHumanSubtitles: boolean,
    displayMode: string,
): PlatformTrackResolution {
    const tracks = Array.from(video.textTracks || []).filter(track => track.kind === 'subtitles' || track.kind === 'captions');
    const activeTracks = tracks.filter(track => track.mode === 'showing' || track.mode === 'hidden');
    const showing = activeTracks.find(track => track.mode === 'showing');
    const original = showing
        || (previousSource && activeTracks.includes(previousSource) ? previousSource : null)
        || activeTracks.find(track => !captionLanguageMatch(track.language, targetLanguage))
        || activeTracks[0]
        || null;
    const entries = tracks.map(track => ({track, languageCode: track.language, name: track.label}));
    const keepTargetTrack = Boolean(
        original
        && original === previousSource
        && previousTarget
        && tracks.includes(previousTarget)
        && preferHumanSubtitles
        && displayMode === 'original-only',
    );
    const human = keepTargetTrack
        ? previousTarget
        : (original && preferHumanSubtitles && displayMode !== 'original-only'
            ? chooseTargetHumanCaptionTrack(entries, targetLanguage)?.track || null : null);
    return {sourceTrack: original, targetTrack: human};
}

/** 管理会议平台自动开启字幕按钮的可逆点击记录。 */
export function createMeetingAutoCaptionOwner(document: Document, window: Window, platform: CaptionPlatform) {
    let clickedButtons = new WeakSet<HTMLElement>();
    const menuButtons = new Set<HTMLElement>();
    let autoButton: HTMLElement | null = null;

    const isVisible = (element: HTMLElement) => {
        const style = window.getComputedStyle(element);
        return style.display !== 'none' && style.visibility !== 'hidden';
    };

    return {
        tryEnable(): void {
            const button = findCaptionEnableButton(document, platform);
            if (button && !clickedButtons.has(button) && isVisible(button)) {
                clickedButtons.add(button); autoButton = button; button.click();
            } else if (!button && platform === 'teams' && !document.querySelector(PLATFORM_CAPTION_SELECTORS.teams)) {
                const step = findTeamsCaptionMenuStep(document);
                if (step && !clickedButtons.has(step) && isVisible(step)) {
                    clickedButtons.add(step); menuButtons.add(step); step.click();
                }
            }
        },
        releaseUserTarget(target: Node): void {
            if (autoButton?.contains(target)) autoButton = null;
            for (const button of menuButtons) if (button.contains(target)) menuButtons.delete(button);
        },
        restore(): void {
            if (autoButton?.isConnected
                && CAPTION_DISABLE_LABEL.test((autoButton.getAttribute('aria-label') || autoButton.textContent || '').trim())) {
                autoButton.click();
                clickedButtons.delete(autoButton);
            }
            autoButton = null;
            for (const button of menuButtons) if (button.isConnected && button.getAttribute('aria-expanded') === 'true') button.click();
            menuButtons.clear();
        },
        resetRoute(): void {
            clickedButtons = new WeakSet();
        },
    };
}
