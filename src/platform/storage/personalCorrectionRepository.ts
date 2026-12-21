/**
 * @file src/platform/storage/personalCorrectionRepository.ts
 * 文件职责：在后台现有加密 IndexedDB 端口中单独保存个人校订及有限撤销信息，并提供受存储监听失效保护的只读穿透缓存。
 * 主要内容：使用专有本地键和原子条件提交，重新读取后校验白名单与版本；readCached() 对缓存快照执行深度冻结并通过 storage.watch 监听同步/备份等外部写入立即失效及可选触发外部变更通知，缺省无 watch 端口时自动绕过缓存，提供 dispose() 解除监听；read() 与 write() 始终直连权威存储并递进失效代次以保证 CAS 线性一致性；不会加入配置、配置备份、同步或阅读历史。
 * 模块边界：只适配持久化端口，不发送消息、不读取网页、不写供应商结果缓存。
 */
import type {ConfigStoragePort} from './configStorage';
import {
    emptyCorrectionSnapshot,
    PERSONAL_CORRECTION_BYTES_LIMIT,
    PersonalCorrectionError,
    validateCorrectionSnapshot,
    type PersonalCorrectionSnapshot,
    type PersonalCorrectionStore,
} from '@/src/core/personal-corrections/public';
export const PERSONAL_CORRECTION_STORAGE_KEY = 'local:personalCorrections' as const;
const UTF8_ENCODER = new TextEncoder();
function deepFreeze<T>(value: T): T {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) {
        for (const item of value) deepFreeze(item);
    } else {
        for (const entry of Object.values(value as Record<string, unknown>)) deepFreeze(entry);
    }
    return Object.freeze(value);
}
export class PersonalCorrectionRepository implements PersonalCorrectionStore {
    private cached: {revision: number; value: PersonalCorrectionSnapshot} | null = null;
    private cacheEpoch = 0;
    private watching = false;
    private unwatch: (() => void) | null = null;
    private writingDepth = 0;
    constructor(
        private readonly storage: ConfigStoragePort,
        private readonly onExternalChange?: () => void,
    ) {
        if (onExternalChange) this.ensureWatch();
    }
    private invalidateCache(): void {
        this.cacheEpoch += 1;
        this.cached = null;
    }
    private ensureWatch(): boolean {
        if (this.watching) return true;
        if (typeof this.storage.watch !== 'function') return false;
        this.unwatch = this.storage.watch(PERSONAL_CORRECTION_STORAGE_KEY, () => {
            this.invalidateCache();
            if (this.writingDepth === 0) this.onExternalChange?.();
        });
        this.watching = true;
        return true;
    }
    dispose(): void {
        const unwatch = this.unwatch;
        this.unwatch = null;
        this.watching = false;
        this.invalidateCache();
        unwatch?.();
    }
    async read(): Promise<{value: PersonalCorrectionSnapshot; expected: unknown}> {
        if (this.storage.writeOwner !== true) throw new PersonalCorrectionError('个人校订只能由后台读取');
        const expected = await this.storage.getItem<unknown>(PERSONAL_CORRECTION_STORAGE_KEY);
        return {value: expected === null ? emptyCorrectionSnapshot() : validateCorrectionSnapshot(expected), expected};
    }
    async readCached(): Promise<PersonalCorrectionSnapshot> {
        if (this.storage.writeOwner !== true) throw new PersonalCorrectionError('个人校订只能由后台读取');
        const canCache = this.ensureWatch();
        if (canCache && this.cached) return this.cached.value;
        const epoch = this.cacheEpoch;
        const {value} = await this.read();
        if (canCache && this.cacheEpoch === epoch) {
            const frozen = deepFreeze(value);
            this.cached = {revision: frozen.state.revision, value: frozen};
            return frozen;
        }
        return value;
    }
    async write(expected: unknown, value: PersonalCorrectionSnapshot): Promise<boolean> {
        if (this.storage.writeOwner !== true || !this.storage.setItemIfUnchanged) throw new PersonalCorrectionError('个人校订存储不支持原子提交');
        this.invalidateCache();
        const valid = validateCorrectionSnapshot(value);
        const baseBytes = UTF8_ENCODER.encode(JSON.stringify({...valid, undo: []})).byteLength;
        const undoBytes = valid.undo.map(item => UTF8_ENCODER.encode(JSON.stringify(item)).byteLength);
        let totalBytes = baseBytes;
        for (let i = 0; i < undoBytes.length; i += 1) totalBytes += undoBytes[i]! + (i > 0 ? 1 : 0);
        // 撤销保留受容量约束；优先移除较旧撤销，不让完整删除因附加快照挤满而失败。
        let dropCount = 0;
        while (totalBytes > PERSONAL_CORRECTION_BYTES_LIMIT && valid.undo.length - dropCount > 1) {
            totalBytes -= undoBytes[dropCount]! + 1;
            dropCount += 1;
        }
        if (dropCount > 0) valid.undo.splice(0, dropCount);
        if (totalBytes > PERSONAL_CORRECTION_BYTES_LIMIT) throw new PersonalCorrectionError('个人校订已达到 4 MiB，请先删除不需要的内容');
        this.writingDepth += 1;
        try {
            const committed = await this.storage.setItemIfUnchanged(PERSONAL_CORRECTION_STORAGE_KEY, expected, valid);
            this.invalidateCache();
            return committed;
        } finally {
            this.writingDepth -= 1;
        }
    }
}
