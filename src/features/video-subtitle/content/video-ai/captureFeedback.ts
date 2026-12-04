/**
 * @file src/features/video-subtitle/content/video-ai/captureFeedback.ts
 * 文件职责：保存播放器菜单与入口共用的本轮 AI 字幕进度和错误提示。
 * 主要内容：接收采集控制器已发布的进度；开始或停止时清空旧反馈，失败时保留已读时长并选择原有的站点提示。
 * 模块边界：只持有显示状态，不决定采集是否可用，不读取音频、调用模型或操作播放器节点。
 */
import type {VideoAiFullCaptureProgress} from './fullCapture';

function emptyProgress(phase: 'idle' | 'capturing'): VideoAiFullCaptureProgress {
    return {
        phase, captureMode: phase === 'capturing' ? 'realtime-scan' : undefined,
        progress: 0, capturedMs: 0, durationMs: 0, transcribedMs: 0, windowIndex: 0, windowCount: 0,
    };
}

export class VideoAiCaptureFeedback {
    progress = emptyProgress('idle');
    error = '';

    get phase() { return this.progress.phase; }

    reset(phase: 'idle' | 'capturing'): void {
        this.progress = emptyProgress(phase);
        this.error = '';
    }

    updateProgress(progress: VideoAiFullCaptureProgress): void {
        // 未发布采集方式时沿用本轮方式；显式的 undefined（如恢复缓存）则清除它。
        this.progress = {...this.progress, ...progress};
    }

    fail(message: string, isX: boolean): void {
        this.progress = {...this.progress, phase: 'error', progress: 0};
        this.error = isX && /扫描副本.*X 视频音频|没有可复制的音频源/.test(message)
            ? '暂时无法生成 AI 字幕，可尝试打开帖子或刷新页面后重试'
            : /decode|解码|audio data/i.test(message)
                ? '当前视频音频格式暂不支持，请重试或使用桌面版 Chrome/Edge'
                : message;
    }
}
