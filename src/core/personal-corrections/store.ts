/**
 * @file src/core/personal-corrections/store.ts
 * 文件职责：在 core 领域层定义个人校订的有限撤销快照结构、存储端口契约与快照完整性校验函数。
 * 主要内容：声明 PersonalCorrectionUndo、PersonalCorrectionSnapshot 与 PersonalCorrectionStore 端口接口，并提供生成空快照的 emptyCorrectionSnapshot 及按撤销上限与唯一标识严格校验的 validateCorrectionSnapshot。
 * 模块边界：仅依赖同目录 personal-corrections 模型与校验规则，不接触 IndexedDB、浏览器存储或服务层编排，供 platform 仓储与 services 共同复用。
 */
import {
    correctionId,
    correctionObject,
    emptyCorrectionState,
    PERSONAL_CORRECTION_UNDO_LIMIT,
    PersonalCorrectionError,
    validateCorrectionRecord,
    validateCorrectionState,
    type PersonalCorrectionRecord,
    type PersonalCorrectionState,
} from './model';

export interface PersonalCorrectionUndo {
    token: string;
    id: string;
    before: PersonalCorrectionRecord | null;
    after: PersonalCorrectionRecord | null;
}

export interface PersonalCorrectionSnapshot {
    state: PersonalCorrectionState;
    undo: PersonalCorrectionUndo[];
}

export interface PersonalCorrectionStore {
    read(): Promise<{value: PersonalCorrectionSnapshot; expected: unknown}>;
    readCached?(): Promise<PersonalCorrectionSnapshot>;
    write(expected: unknown, value: PersonalCorrectionSnapshot): Promise<boolean>;
}

export function emptyCorrectionSnapshot(): PersonalCorrectionSnapshot {
    return {state: emptyCorrectionState(), undo: []};
}

export function validateCorrectionSnapshot(value: unknown): PersonalCorrectionSnapshot {
    const raw = correctionObject(value);
    if (!Array.isArray(raw.undo) || raw.undo.length > PERSONAL_CORRECTION_UNDO_LIMIT) {
        throw new PersonalCorrectionError('校订撤销格式无效');
    }
    const snapshot = {
        state: validateCorrectionState(raw.state),
        undo: raw.undo.map(item => {
            const entry = correctionObject(item);
            const id = correctionId(entry.id);
            const before = entry.before === null ? null : validateCorrectionRecord(entry.before);
            const after = entry.after === null ? null : validateCorrectionRecord(entry.after);
            if ((!before && !after) || (before && before.id !== id) || (after && after.id !== id)) {
                throw new PersonalCorrectionError('校订撤销关系无效');
            }
            return {token: correctionId(entry.token), id, before, after};
        }),
    };
    if (new Set(snapshot.undo.map(entry => entry.token)).size !== snapshot.undo.length) {
        throw new PersonalCorrectionError('校订撤销标识重复');
    }
    return snapshot;
}
