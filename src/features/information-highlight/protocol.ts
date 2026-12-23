/**
 * @file src/features/information-highlight/protocol.ts
 * 文件职责：定义信息高亮的跨上下文纯数据类型协议。
 * 主要内容：阅读会话状态、UTF-16 分数区间与评分结果结构；不包含 DOM 或浏览器平台对象。
 * 模块边界：纯类型定义，只导出 feature 公共数据结构，不导出内容脚本控制器或界面实现；偏好类型复用 core 配置。
 */
import type {InformationHighlightMode} from '@/src/core/config/informationHighlight';

export interface InformationHighlightState {
    enabled: boolean;
    phase: 'idle' | 'analyzing' | 'active' | 'paused' | 'error' | 'unsupported';
    sessionId: string;
    processedParagraphs: number;
    queuedParagraphs: number;
    highlightedSpans: number;
    mode: InformationHighlightMode;
    errorCode?: string;
    hidden?: boolean;
}
export interface InformationHighlightSpan {start: number; end: number; score: number}
export interface InformationHighlightResult {spans: InformationHighlightSpan[]; engine: string}
