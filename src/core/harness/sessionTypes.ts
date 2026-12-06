/**
 * @file src/core/harness/sessionTypes.ts
 * 文件职责：在 core 领域层集中声明 Harness 短期阅读会话、问答 turn、分页摘要与代次令牌的数据合同。
 * 主要内容：定义 HarnessStoredTurnStatus、HarnessStoredTurn、HarnessSession、HarnessSessionSummary、HarnessSessionGenerationToken 与 HarnessSessionStore 存储端口接口。
 * 模块边界：纯 TypeScript 类型声明文件，仅引用 core/config/harness 动作枚举，不包含持久化实现、浏览器 API 或运行时逻辑。
 */
import type {HarnessActionId} from '@/src/core/config/harness';

export type HarnessStoredTurnStatus = 'streaming' | 'completed' | 'stopped' | 'error';

export interface HarnessStoredTurn {
    id: string;
    question: string;
    answer: string;
    intent: HarnessActionId;
    status: HarnessStoredTurnStatus;
    createdAt: number;
    service: string;
    model: string;
}

export interface HarnessSession {
    id: string;
    text: string;
    context: string;
    createdAt: number;
    updatedAt: number;
    intent: HarnessActionId;
    turns: HarnessStoredTurn[];
}

export interface HarnessSessionSummary {
    id: string;
    text: string;
    intent: HarnessActionId;
    updatedAt: number;
    turnCount: number;
}

export interface HarnessSessionGenerationToken {
    readonly epoch: number;
    readonly sessionId: string;
    readonly generation: number;
}

export interface HarnessSessionStore {
    captureGeneration(sessionId: string): HarnessSessionGenerationToken;
    upsertTurn(session: Omit<HarnessSession, 'turns'>, turn: HarnessStoredTurn, token: HarnessSessionGenerationToken): Promise<boolean>;
    get(id: string): Promise<HarnessSession | null>;
    getBatch?(ids: readonly string[]): Promise<Record<string, HarnessSession>>;
    list(offset?: number, limit?: number): Promise<{sessions: HarnessSessionSummary[]; hasMore: boolean}>;
    delete(id: string): Promise<void>;
    clear(): Promise<void>;
    prune(): Promise<number>;
    recoverInterrupted?(): Promise<void>;
}
