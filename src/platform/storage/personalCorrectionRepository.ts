/**
 * @file src/platform/storage/personalCorrectionRepository.ts
 * 文件职责：在后台现有加密 IndexedDB 端口中单独保存个人校订及有限撤销信息，并提供受存储监听失效保护的只读穿透缓存。
 * 主要内容：使用专有本地键和原子条件提交，重新读取后校验白名单与版本；readCached() 缓存最新修订快照并通过 storage.watch 监听同步/备份等外部写入立即失效，read() 与 write() 始终直连权威存储并递进失效代次以保证 CAS 线性一致性；不会加入配置、配置备份、同步或阅读历史。
 * 模块边界：只适配持久化端口，不发送消息、不读取网页、不写供应商结果缓存。
 */
import type {ConfigStoragePort} from './configStorage';
import {emptyCorrectionSnapshot, validateCorrectionSnapshot, type PersonalCorrectionSnapshot, type PersonalCorrectionStore} from '@/src/services/personal-corrections/store';
import {PERSONAL_CORRECTION_BYTES_LIMIT, PersonalCorrectionError} from '@/src/core/personal-corrections/public';
export const PERSONAL_CORRECTION_STORAGE_KEY = 'local:personalCorrections' as const;
export class PersonalCorrectionRepository implements PersonalCorrectionStore {
    private cached: {revision: number; value: PersonalCorrectionSnapshot} | null = null;
    private cacheEpoch = 0;
    private watching = false;
    constructor(private readonly storage: ConfigStoragePort) {}
    private invalidateCache(): void {
        this.cacheEpoch += 1;
        this.cached = null;
    }
    private ensureWatch(): void {
        if (this.watching) return;
        this.watching = true;
        this.storage.watch(PERSONAL_CORRECTION_STORAGE_KEY, () => {
            this.invalidateCache();
        });
    }
    async read(): Promise<{value: PersonalCorrectionSnapshot; expected: unknown}> {
        if (this.storage.writeOwner !== true) throw new PersonalCorrectionError('个人校订只能由后台读取');
        const expected = await this.storage.getItem<unknown>(PERSONAL_CORRECTION_STORAGE_KEY);
        return {value: expected === null ? emptyCorrectionSnapshot() : validateCorrectionSnapshot(expected), expected};
    }
    async readCached(): Promise<PersonalCorrectionSnapshot> {
        if (this.storage.writeOwner !== true) throw new PersonalCorrectionError('个人校订只能由后台读取');
        this.ensureWatch();
        if (this.cached) return this.cached.value;
        const epoch = this.cacheEpoch;
        const {value} = await this.read();
        if (this.cacheEpoch === epoch) {
            this.cached = {revision: value.state.revision, value};
        }
        return value;
    }
    async write(expected: unknown, value: PersonalCorrectionSnapshot): Promise<boolean> {
        if (this.storage.writeOwner !== true || !this.storage.setItemIfUnchanged) throw new PersonalCorrectionError('个人校订存储不支持原子提交');
        this.invalidateCache();
        const valid = validateCorrectionSnapshot(value);
        const bytes = () => new TextEncoder().encode(JSON.stringify(valid)).length;
        // 撤销保留受容量约束；优先移除较旧撤销，不让完整删除因附加快照挤满而失败。
        while (bytes() > PERSONAL_CORRECTION_BYTES_LIMIT && valid.undo.length > 1) valid.undo.shift();
        if (bytes() > PERSONAL_CORRECTION_BYTES_LIMIT) throw new PersonalCorrectionError('个人校订已达到 4 MiB，请先删除不需要的内容');
        const committed = await this.storage.setItemIfUnchanged(PERSONAL_CORRECTION_STORAGE_KEY, expected, valid);
        this.invalidateCache();
        return committed;
    }
}
