/**
 * @file src/features/writing-assistant/types.ts
 * 文件职责：定义写作面板与后台之间有界、无凭据的流式消息协议。
 * 主要内容：声明动作意图、用户要求、草稿、可预览上下文、目标语言、篇幅、语气、可选默认写作要求、站点标识与用途通道（主草稿/对照译文），以及带结构化错误码的响应与流式事件类型。
 * 模块边界：仅定义纯类型契约，页面不能通过请求覆盖后台密钥或服务地址。
 */
import type {WritingIntent, WritingLength, WritingSiteId, WritingTone} from '@/src/core/config/writing';
import type {WritingReadinessIssue} from '@/src/core/config/writingReadiness';

export type WritingRequestPurpose = 'main' | 'reference';

export type WritingErrorCode =
    | Exclude<WritingReadinessIssue, null>
    | 'timeout'
    | 'aborted'
    | 'configuration-changed'
    | 'invalid-request'
    | 'network'
    | 'unknown';

export interface WritingRequest {
    type: 'fluentReadWriting';
    action: 'run';
    requestId: string;
    purpose?: WritingRequestPurpose;
    intent: WritingIntent;
    instruction: string;
    draft: string;
    context: string;
    language: string;
    tone: WritingTone;
    length?: WritingLength;
    customPrompt?: string;
    site?: WritingSiteId;
    /** 本地毫秒级预检检出的问题摘要（最多 10 条、每条 ≤120 字符），供 AI 深度润色参考。 */
    precheckHints?: readonly string[];
}

export type WritingResponse =
    | {success: true; text: string; service: string; model: string}
    | {success: false; error: string; errorCode?: WritingErrorCode; cancelled?: boolean; reason?: 'configuration-changed'};

export type WritingProgress =
    | {kind: 'text'; text: string}
    | {kind: 'model'; service: string; model: string};

export type WritingStreamMessage = {requestId: string} & (
    | {type: 'progress'; progress: WritingProgress}
    | {type: 'result'; response: WritingResponse}
);
