/**
 * @file src/features/vocabulary/source.ts
 * 文件职责：校验收藏视频片段与文档阅读器的来源位置，并为学习中心构造可靠的回出处链接。
 * 主要内容：支持 YouTube、X、Bilibili 与普通网页视频的平台和原始时间校验，剔除追踪参数与身份凭证；校验文档指纹、页码与章节来源；生成对应平台或 FluentRead 的定位链接，以及没有可靠地址时的恢复状态。
 * 模块边界：纯领域函数不访问数据库、网络或播放器；内容运行时按自身生命周期恢复时间点，UI 负责提示网站可能失效并允许读者按标题找回。
 */
import type {VocabularyContext, VocabularyEntry} from './learningModel';
import type {VocabularyDocumentSource, VocabularyVideoSource} from './protocol';

const MAX_VIDEO_TIME_MS = 7 * 24 * 60 * 60 * 1_000;
const VALID_VIDEO_PLATFORMS = new Set<VocabularyVideoSource['platform']>(['youtube', 'x', 'bilibili', 'web']);

/** 非法平台、负数、非整数及无界时间全部丢弃；不把错误时间钳制成另一个片段。 */
export function sanitizeVocabularyVideoSource(value: unknown): VocabularyVideoSource | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
    const source = value as Record<string, unknown>;
    if (typeof source.platform !== 'string' || !VALID_VIDEO_PLATFORMS.has(source.platform as VocabularyVideoSource['platform'])) return;
    if (typeof source.startMs !== 'number' || typeof source.endMs !== 'number'
        || !Number.isSafeInteger(source.startMs) || !Number.isSafeInteger(source.endMs)
        || source.startMs < 0 || source.endMs <= source.startMs || source.endMs > MAX_VIDEO_TIME_MS) return;
    return {platform: source.platform as VocabularyVideoSource['platform'], startMs: source.startMs, endMs: source.endMs};
}

/** 校验文档/PDF 来源指纹、可选页码与章节名称，剔除控制字符并拒绝空指纹。 */
export function sanitizeVocabularyDocumentSource(value: unknown): VocabularyDocumentSource | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return;
    const raw = value as Record<string, unknown>;
    if (typeof raw.fingerprint !== 'string') return;
    const fingerprint = raw.fingerprint.replace(/[\u0000-\u001F\u007F]/gu, '').trim();
    if (!fingerprint || fingerprint.length > 256) return;
    const page = typeof raw.page === 'number' && Number.isSafeInteger(raw.page) && raw.page >= 1 && raw.page <= 1_000_000
        ? raw.page
        : undefined;
    const rawSection = typeof raw.section === 'string'
        ? raw.section.replace(/[\u0000-\u001F\u007F]/gu, '').trim().slice(0, 240)
        : '';
    return {
        fingerprint,
        ...(page !== undefined ? {page} : {}),
        ...(rawSection ? {section: rawSection} : {}),
    };
}

/** 来源仅允许明确的视频身份，不将本地、blob、搜索页或平台首页伪装成可跳转片段。 */
export function sanitizeVocabularyVideoUrl(value: unknown, platform: VocabularyVideoSource['platform']): string | undefined {
    if (typeof value !== 'string' || value.length > 2_048) return;
    let url: URL;
    try { url = new URL(value); } catch { return; }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return;
    if (url.username || url.password) return;
    if (platform === 'web') {
        url.hash = '';
        const href = url.href;
        return href.length <= 2_048 ? href : undefined;
    }
    if (url.port) return;
    if (platform === 'youtube') {
        let id: string | null;
        if (url.hostname === 'youtu.be') id = url.pathname.slice(1);
        else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname)) {
            id = url.pathname === '/watch' ? url.searchParams.get('v') : /^\/(?:shorts|embed|live)\/([^/]+)\/?$/u.exec(url.pathname)?.[1] ?? null;
        } else return;
        return id && /^[a-zA-Z0-9_-]{11}$/u.test(id) ? `https://www.youtube.com/watch?v=${id}` : undefined;
    }
    if (platform === 'bilibili') {
        if (!['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(url.hostname)) return;
        const videoMatch = /^\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?$/iu.exec(url.pathname);
        if (videoMatch) {
            const pageParam = url.searchParams.get('p');
            const part = pageParam && /^[1-9]\d*$/u.test(pageParam) && pageParam !== '1' ? `?p=${pageParam}` : '';
            return `https://www.bilibili.com/video/${videoMatch[1]}${part}`;
        }
        const bangumiMatch = /^\/bangumi\/play\/((?:ep|ss)\d+)\/?$/iu.exec(url.pathname);
        return bangumiMatch ? `https://www.bilibili.com/bangumi/play/${bangumiMatch[1]}` : undefined;
    }
    if (!['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)) return;
    const status = /^\/([a-zA-Z0-9_]{1,15})\/status\/(\d+)(\/video\/[1-9]\d*)?\/?$/u.exec(url.pathname);
    return status ? `https://x.com/${status[1]}/status/${status[2]}${status[3] ?? ''}` : undefined;
}

/** 优先展示最近的视频片段，句子本身没有额外挖空语境时也仍能回到出处。 */
export function vocabularySourceContext(entry: Pick<VocabularyEntry, 'contexts'>): VocabularyContext | undefined {
    let newest: VocabularyContext | undefined;
    for (const context of entry.contexts) {
        if ((context.video || context.sourceUrl) && (!newest || context.capturedAt >= newest.capturedAt)) newest = context;
    }
    return newest;
}

function formatTime(milliseconds: number): string {
    const seconds = Math.floor(milliseconds / 1_000);
    const minutes = Math.floor(seconds / 60);
    return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

export interface VocabularySourceLink {
    href?: string;
    timeLabel?: string;
    unavailable: boolean;
}

/** X 与普通网页的 fragment 只由 FluentRead 恢复；YouTube 与 Bilibili 附带标准秒级时间戳参数。 */
export function vocabularySourceLink(context: Pick<VocabularyContext, 'sourceUrl' | 'video'> | undefined): VocabularySourceLink {
    if (!context) return {unavailable: false};
    const video = sanitizeVocabularyVideoSource(context.video);
    if (video) {
        const url = sanitizeVocabularyVideoUrl(context.sourceUrl, video.platform);
        const timeLabel = `${formatTime(video.startMs)}–${formatTime(video.endMs)}`;
        if (!url) return {timeLabel, unavailable: true};
        const position = video.platform === 'youtube'
            ? `&t=${video.startMs / 1_000}s`
            : video.platform === 'bilibili'
                ? `${url.includes('?') ? '&' : '?'}t=${Math.floor(video.startMs / 1_000)}`
                : `#fluentread-video=${video.startMs},${video.endMs}`;
        return {href: `${url}${position}`, timeLabel, unavailable: false};
    }
    if (!context.sourceUrl) return {unavailable: false};
    try {
        const url = new URL(context.sourceUrl);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return {unavailable: true};
        url.username = ''; url.password = '';
        return {href: url.toString(), unavailable: false};
    } catch { return {unavailable: true}; }
}
