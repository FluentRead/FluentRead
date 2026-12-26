/**
 * @file src/features/document-translation/services/historyCommitter.ts
 * 文件职责：协调文档任务修订与本地历史保存的确认时机，只有数据库接受快照后才标记任务已保存。
 * 主要内容：同一文件历史按发起顺序串行写入，同一任务修订在途时复用一次保存；失败或容量拒绝保留 dirty 状态供后续重试，旧确认不会降低较新的已保存修订，结算后释放队列与任务引用。
 * 模块边界：只协调传入的历史保存端口和任务修订，不读取页面或全局配置、不构造解析快照、不清理历史数据库，也不把文档发送到网络。
 */
import type {DocumentHistoryRecord} from './history';

interface DocumentHistoryRevisionOwner {
    revision: number;
    savedRevision?: number;
}

export function createDocumentHistoryCommitter<T extends DocumentHistoryRevisionOwner = DocumentHistoryRevisionOwner>(save: (record: DocumentHistoryRecord, owner: T) => Promise<boolean>) {
    interface QueuedSave {
        owner: T;
        record: DocumentHistoryRecord;
        revision: number;
        promise: Promise<boolean>;
        waiters: Array<(written: boolean) => void>;
    }
    interface DocumentSlot {
        inFlight: QueuedSave;
        queued: QueuedSave | null;
    }
    const slots = new Map<string, DocumentSlot>();

    const settle = (entry: QueuedSave, written: boolean) => {
        if (written) entry.owner.savedRevision = Math.max(entry.owner.savedRevision ?? -1, entry.revision);
        for (const resolve of entry.waiters) resolve(written);
    };

    const run = (id: string, entry: QueuedSave) => {
        Promise.resolve()
            .then(() => save(entry.record, entry.owner))
            .catch(() => false)
            .then(written => {
                settle(entry, written);
                const slot = slots.get(id)!;
                if (slot.queued) {
                    const next = slot.queued;
                    slot.queued = null;
                    slot.inFlight = next;
                    run(id, next);
                    return;
                }
                slots.delete(id);
            });
    };

    const createEntry = (owner: T, record: DocumentHistoryRecord, revision: number): QueuedSave => {
        let resolve!: (written: boolean) => void;
        const promise = new Promise<boolean>(done => {resolve = done;});
        return {owner, record, revision, promise, waiters: [resolve]};
    };

    return {
        save(owner: T, record: DocumentHistoryRecord): Promise<boolean> {
            const revision = owner.revision;
            if (revision === owner.savedRevision) return Promise.resolve(true);
            const id = record.id;
            const slot = slots.get(id);
            if (!slot) {
                const entry = createEntry(owner, record, revision);
                slots.set(id, {inFlight: entry, queued: null});
                run(id, entry);
                return entry.promise;
            }
            if (slot.inFlight.owner === owner && slot.inFlight.revision === revision) {
                return slot.inFlight.promise;
            }
            if (slot.queued) {
                if (slot.queued.owner === owner && slot.queued.revision === revision) {
                    return slot.queued.promise;
                }
                const superseded = slot.queued;
                const next = createEntry(owner, record, revision);
                if (superseded.owner === owner) next.waiters.push(...superseded.waiters);
                else for (const resolve of superseded.waiters) resolve(false);
                slot.queued = next;
                return next.promise;
            }
            const entry = createEntry(owner, record, revision);
            slot.queued = entry;
            return entry.promise;
        },
    };
}
