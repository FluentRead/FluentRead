/**
 * @file src/core/harness/learningMemory.ts
 * 文件职责：在 core 领域层定义长期学习笔记的数据模型、容量上限、存储端口接口与输入合法性校验。
 * 主要内容：导出 LEARNING_MEMORY_LIMIT、LEARNING_MEMORY_CONTENT_LIMIT、LearningMemory 契约、LearningMemoryStore 端口、LearningMemoryError，以及 UUID 与正文校验函数 validateLearningMemoryId、validateLearningMemoryInput。
 * 模块边界：零外部依赖的纯领域模块，不接触 IndexedDB、浏览器扩展 API、模型服务或界面组件，供 platform 仓储与 harness 服务共同依赖。
 */
import {isRecord} from '@/src/shared/function/guards';

export const LEARNING_MEMORY_LIMIT = 200;
export const LEARNING_MEMORY_CONTENT_LIMIT = 2000;
export type LearningMemoryKind = 'preference' | 'lesson' | 'note';

export interface LearningMemory {
    id: string;
    content: string;
    kind: LearningMemoryKind;
    createdAt: number;
    updatedAt: number;
}

export interface LearningMemoryInput {
    id?: string;
    content: string;
    kind: LearningMemoryKind;
}

export interface LearningMemoryStore {
    captureGeneration(): Promise<number>;
    list(): Promise<LearningMemory[]>;
    save(input: LearningMemoryInput, generation?: number): Promise<LearningMemory>;
    delete(id: string): Promise<void>;
    clear(): Promise<void>;
}

export class LearningMemoryError extends Error {}

export function validateLearningMemoryId(value: unknown): string {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) {
        throw new LearningMemoryError('学习笔记标识无效');
    }
    return value.toLowerCase();
}

export function validateLearningMemoryInput(value: unknown): LearningMemoryInput {
    if (!isRecord(value)) throw new LearningMemoryError('学习笔记内容无效');
    if (value.kind !== 'preference' && value.kind !== 'lesson' && value.kind !== 'note') {
        throw new LearningMemoryError('请选择有效的学习笔记分类');
    }
    if (typeof value.content !== 'string' || !value.content.trim()) {
        throw new LearningMemoryError('请填写学习笔记内容');
    }
    const content = value.content.trim();
    if (content.length > LEARNING_MEMORY_CONTENT_LIMIT) {
        throw new LearningMemoryError(`学习笔记不能超过 ${LEARNING_MEMORY_CONTENT_LIMIT} 个字符`);
    }
    return {
        content,
        kind: value.kind,
        ...(value.id === undefined ? {} : {id: validateLearningMemoryId(value.id)}),
    };
}
