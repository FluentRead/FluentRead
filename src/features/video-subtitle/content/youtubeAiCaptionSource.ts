/**
 * @file src/features/video-subtitle/content/youtubeAiCaptionSource.ts
 * 文件职责：绑定 YouTube 直达音轨与当前播放器，隔离广告、导航、播放器替换及迟到的识别结果。
 * 主要内容：菜单仅缓存媒体身份与合格时长，不保存签名 URL；显式请求和读取时重新核验页面发布的音轨。自有空容器只为无原生字幕 DOM 的视频提供渲染锚点，字幕文字直接取自运行时的 AI 时间轴。
 * 模块边界：不操作原生 CC、TextTrack、播放位置或媒体流；字幕样式、模型会话和音频传输各由既有模块负责。
 */
import {discoverYoutubeDirectAudio, youtubeAudioVideoId} from './youtubeAudio';
import {readYoutubeDirectAudio, YOUTUBE_AUDIO_READ_ERROR} from './youtubeAudioReader';
import {VIDEO_AI_CAPTION_CONTAINER_ID} from './ui';
import type {VideoPlayerTarget} from './videoPlayerLocator';

type Target = Pick<VideoPlayerTarget, 'player' | 'video'>;
type Binding = Target & {id: string; duration: number | null};

export function createYoutubeAiCaptionSource(document: Document, location: Location, target: () => Target | null) {
    let qualification: Binding | undefined;
    let generation: Binding | undefined;
    let anchor: HTMLElement | undefined;
    const ad = () => Boolean(target()?.player.matches('.ad-showing, .ad-interrupting'));
    const matches = (binding: Binding | undefined) => {
        const current = target();
        return Boolean(binding && current && current.video === binding.video && current.player === binding.player
            && binding.id === youtubeAudioVideoId(location) && binding.duration !== null && Number.isFinite(current.video.duration)
            && Math.abs(current.video.duration - binding.duration) <= 1 && current.video.isConnected && current.player.contains(current.video)
            && !current.video.mediaKeys && !ad());
    };
    const discover = () => {
        const current = target(), id = youtubeAudioVideoId(location);
        if (!current || !id || !current.player.contains(current.video) || current.video.mediaKeys || ad()) return null;
        const track = discoverYoutubeDirectAudio(document, id);
        qualification = {...current, id, duration: track?.duration ?? null};
        return matches(qualification) ? track : null;
    };
    const available = (fresh = false) => {
        const current = target();
        return fresh || qualification?.id !== youtubeAudioVideoId(location) || qualification?.video !== current?.video || qualification?.player !== current?.player
            ? Boolean(discover()) : matches(qualification);
    };
    return {
        available, ad,
        begin() { generation = available(true) ? qualification : undefined; return Boolean(generation); },
        current: () => matches(generation),
        async read(video: HTMLMediaElement, signal: AbortSignal) {
            const owner = generation;
            const track = discover();
            if (!track || owner?.video !== video || !matches(owner)) throw new Error(YOUTUBE_AUDIO_READ_ERROR);
            return readYoutubeDirectAudio(track, signal, () => owner === generation && matches(owner));
        },
        container() {
            const player = generation!.player;
            if (!anchor) { anchor = document.createElement('div'); anchor.id = VIDEO_AI_CAPTION_CONTAINER_ID; anchor.hidden = true; }
            if (anchor.parentElement !== player) player.appendChild(anchor);
            return anchor;
        },
        stop() { qualification = undefined; generation = undefined; anchor?.remove(); anchor = undefined; },
    };
}
