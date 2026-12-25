/**
 * @file src/core/harness/writingProtocol.ts
 * 文件职责：定义写作面板与后台写作运行时之间有界、无凭据的可序列化流式消息协议。
 * 主要内容：声明 WritingRequestPurpose、WritingErrorCode、WritingRequest、WritingResponse、WritingProgress 与 WritingStreamMessage，使 services/writing 单向依赖 core 层而非反向引用 features。
 * 模块边界：位于 src/core 纯契约层，只描述消息数据结构，不包含模型请求、配置读写或页面交互逻辑。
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
