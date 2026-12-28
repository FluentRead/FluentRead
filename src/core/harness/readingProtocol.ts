/**
 * @file src/core/harness/readingProtocol.ts
 * 文件职责：声明划词阅读卡与后台 Harness 运行时共享的可序列化请求、响应与流式进度协议。
 * 主要内容：限定 ReadingSelection（含仅客户端使用的材料来源）、近期问答、ReadingRequest、ReadingResponse、ReadingProgress 与 ReadingStreamMessage，使 services/harness 不再反向依赖 features/reading-assistant。
 * 模块边界：位于 src/core 纯契约层，不包含密钥、DOM 节点、页面 URL 读取或任何运行时副作用。
 */
import type {HarnessActionId} from '@/src/core/config/harness';
import type {MaterialSelection} from '@/src/core/learning/materialTypes';

export interface ReadingSelection {
    text: string;
    context: string;
    sentence: string;
    /** 仅供本机学习关联，调用模型时必须移除此字段。 */
    material?: MaterialSelection;
}

export interface ReadingTurn {
    question: string;
    answer: string;
}

export interface ReadingRequest {
    type: 'fluentReadHarness';
    action: 'run';
    requestId: string;
    selection: ReadingSelection;
    intent: HarnessActionId;
    /** 本次划词卡片当前选中的目标语言覆盖（不修改全局配置）；缺省时后台使用 config.to。 */
    targetLanguage?: string;
    /** 学习中心的定向任务，提示词在后台组装；question 仅保存用户可读的问题或造句。 */
    studyMode?: 'understand' | 'use' | 'sentence';
    question: string;
    history?: ReadingTurn[];
    sessionId?: string;
    anchorTurnId?: string;
}

export type ReadingResponse =
    | {success: true; text: string; service: string; model: string; sessionId?: string; turnId?: string; persistenceWarning?: string; memoryCount?: number}
    | {success: false; error: string; cancelled?: boolean};

export type ReadingProgress =
    | {kind: 'model'; service: string; model: string}
    | {kind: 'memory'; count: number; warning?: string}
    | {kind: 'text'; text: string}
    | {kind: 'session'; sessionId?: string; turnId?: string; persistent: boolean; warning?: string};

export type ReadingStreamMessage =
    | {type: 'progress'; requestId: string; progress: ReadingProgress}
    | {type: 'result'; requestId: string; response: ReadingResponse};
