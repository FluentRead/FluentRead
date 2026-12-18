/**
 * @file src/features/selection-translation/dictionary/importWorker.ts
 * 文件职责：在独立 Worker 内完成离线词典解析与索引写入，避免设置页面卡顿。
 * 主要内容：接收 File 列表、校验总容量，传回原子安装结果；解析或配额失败时返回可显示错误。
 * 模块边界：仅由扩展设置页创建，不消费网页消息、不访问网络；关闭 Worker 即停止尚未提交的导入。
 */
import {parseDictionaryFiles, DICTIONARY_IMPORT_BYTES} from './imports';
import {DictionaryRepository} from '@/src/platform/storage/dictionaryRepository';

export interface DictionaryImportWorkerScope {
    onmessage: ((event: MessageEvent<{id: string; files: File[]}>) => void) | null;
    onmessageerror?: ((event: MessageEvent) => void) | null;
    postMessage(value: unknown): void;
}

/** 安装离线词典导入 Worker 消息监听，供独立 WXT unlisted script 与单测共用。 */
export function startDictionaryImportWorker(
    scope: DictionaryImportWorkerScope = self as unknown as DictionaryImportWorkerScope,
): void {
    scope.onmessageerror = () => scope.postMessage({success: false, error: 'Failed to read dictionary import payload'});
    scope.onmessage = event => {
        void (async () => {
            const payload = event?.data as {id?: unknown; files?: unknown} | null | undefined;
            const id = typeof payload?.id === 'string' && payload.id.trim() ? payload.id : '';
            const files = payload?.files;
            if (!id || !Array.isArray(files) || files.length === 0) {
                throw new Error('Select dictionary files up to 128 MiB');
            }
            let declaredTotal = 0;
            for (const file of files) {
                if (!file || typeof file !== 'object' || typeof file.name !== 'string'
                    || typeof file.size !== 'number' || !Number.isFinite(file.size) || file.size < 0
                    || typeof file.arrayBuffer !== 'function') {
                    throw new Error('Select dictionary files up to 128 MiB');
                }
                declaredTotal += file.size;
                if (declaredTotal > DICTIONARY_IMPORT_BYTES) throw new Error('Select dictionary files up to 128 MiB');
            }
            const loaded: Array<{name: string; bytes: Uint8Array}> = [];
            let actualTotal = 0;
            for (const file of files) {
                const bytes = new Uint8Array(await file.arrayBuffer());
                actualTotal += bytes.byteLength;
                if (actualTotal > DICTIONARY_IMPORT_BYTES) throw new Error('Select dictionary files up to 128 MiB');
                loaded.push({name: file.name, bytes});
            }
            const dictionary = await parseDictionaryFiles(loaded);
            const database = new DictionaryRepository();
            try {scope.postMessage({success: true, data: await database.install(id, dictionary)});}
            finally {database.close();}
        })().catch(error => scope.postMessage({success: false, error: error instanceof Error ? error.message : String(error)}));
    };
}
