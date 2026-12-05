/**
 * @file src/providers/translation/freeImageBatch.ts
 * 文件职责：为图片翻译的免费单文本线路提供多句安全组装、严格逐行拆分及先探测后有界并发分块执行。
 * 主要内容：按各免费线路的字符/URL 预算把相邻单行 OCR 句子打包为换行分隔的批次，跳过多行段、超长单句与已有槽包；严格核对返回行数并在不匹配时抛请求级对齐错误（不冷却线路）；通过首块探测验证线路健康和换行兼容后再以有界并发执行剩余块，取消或任一块失败立即中止同组在途块。
 * 模块边界：纯分块与并发编排辅助，不直接发起 HTTP 请求、不读取扩展配置或路由健康，具体线路调用和逐槽校验由 free-translation 注入。
 */
import {getTranslationGlossarySourceSlots} from '@/src/services/translation/requestSnapshot';
import {abortErrorFromSignal} from '@/src/platform/http/runtime';

export interface FreeImagePackLimits {
    readonly maxItems: number;
    readonly maxCodepoints: number;
}

export interface PackedImageChunk {
    readonly indexes: readonly number[];
    readonly sources: readonly string[];
    readonly packed: boolean;
}

/** 单文本免费线路对多句换行合批的保守上限（留足编码、查询串和输出余量）；MyMemory 不参与换行合批。 */
const FREE_IMAGE_PACK_LIMITS: Readonly<Record<string, FreeImagePackLimits>> = Object.freeze({
    bilibiliFree: {maxItems: 12, maxCodepoints: 1_500},
    volcengineFree: {maxItems: 8, maxCodepoints: 800},
    alibabaFree: {maxItems: 8, maxCodepoints: 800},
    laraFree: {maxItems: 8, maxCodepoints: 800},
    icibaFree: {maxItems: 8, maxCodepoints: 800},
    so360Free: {maxItems: 8, maxCodepoints: 800},
    itranslateFree: {maxItems: 8, maxCodepoints: 800},
    translateComFree: {maxItems: 8, maxCodepoints: 800},
    ponsFree: {maxItems: 8, maxCodepoints: 800},
    wikimediaMintFree: {maxItems: 8, maxCodepoints: 800},
    glosbeFree: {maxItems: 8, maxCodepoints: 800},
    lindatFree: {maxItems: 8, maxCodepoints: 800},
    tartuNlpFree: {maxItems: 8, maxCodepoints: 800},
    duckDuckGoFree: {maxItems: 8, maxCodepoints: 800},
    miraiFree: {maxItems: 8, maxCodepoints: 800},
    yandexFree: {maxItems: 8, maxCodepoints: 600},
    youdaoFree: {maxItems: 6, maxCodepoints: 400},
});

/** 打包换行响应行数不匹配只表示本线路不支持当前多句拼接，不冷却该线路的普通翻译。 */
export class PackedImageBatchAlignmentError extends Error {
    readonly freeFailure = 'request';
    readonly packedAlignmentFailure = true;

    constructor() {
        super('免费翻译图片合批返回行数与原文不一致');
    }
}

export const FREE_IMAGE_BACKUP_GROUP_MAX_ITEMS = 4;
export const FREE_IMAGE_BACKUP_GROUP_MAX_CODEPOINTS = 600;

export function getFreeImagePackLimits(providerId: string): FreeImagePackLimits | undefined {
    return Object.hasOwn(FREE_IMAGE_PACK_LIMITS, providerId) ? FREE_IMAGE_PACK_LIMITS[providerId] : undefined;
}

/** 降级模式减半块大小与码点上限，降低慢线路单次超时风险。 */
export function reduceFreeImagePackLimits(limits: FreeImagePackLimits): FreeImagePackLimits {
    return {
        maxItems: Math.max(2, Math.floor(limits.maxItems / 2)),
        maxCodepoints: Math.max(200, Math.floor(limits.maxCodepoints / 2)),
    };
}

function codepointLength(text: string): number {
    let count = 0;
    for (const _char of text) count += 1;
    return count;
}

function isPackableSingleLine(source: string, maxCodepoints: number): number {
    const content = source.trim();
    if (!content || /[\r\n]/u.test(content) || getTranslationGlossarySourceSlots(source)) return 0;
    const length = codepointLength(content);
    return length <= maxCodepoints ? length : 0;
}

/** 将同图 OCR 原文切分为打包单行块与独立多行/超长块，严格保留原顺序。 */
export function groupPackedImageSources(
    sources: readonly string[],
    limits: FreeImagePackLimits,
): PackedImageChunk[] {
    const chunks: PackedImageChunk[] = [];
    let current: {indexes: number[]; sources: string[]; codepoints: number} | undefined;
    const flush = () => {
        if (!current) return;
        chunks.push({
            indexes: current.indexes,
            sources: current.sources,
            packed: current.sources.length > 1,
        });
        current = undefined;
    };

    for (let index = 0; index < sources.length; index += 1) {
        const source = sources[index]!;
        const length = isPackableSingleLine(source, limits.maxCodepoints);
        if (length === 0) {
            flush();
            chunks.push({indexes: [index], sources: [source], packed: false});
            continue;
        }
        const cost = (current ? 1 : 0) + length;
        if (!current || current.sources.length >= limits.maxItems || current.codepoints + cost > limits.maxCodepoints) {
            flush();
            current = {indexes: [index], sources: [source], codepoints: length};
        } else {
            current.indexes.push(index);
            current.sources.push(source);
            current.codepoints += cost;
        }
    }
    flush();
    return chunks;
}

export interface FreeImageBackupGroup {
    readonly ordinals: readonly number[];
    readonly sources: readonly string[];
}

/** 为跨线路分布式兜底切分未完成的剩余槽位，每组不超过 4 条 / 600 码点，便于多线路并行快速收尾。 */
export function groupFreeImageBackupIndices(
    missingOrdinals: readonly number[],
    sources: readonly string[],
): FreeImageBackupGroup[] {
    const groups: FreeImageBackupGroup[] = [];
    let current: {ordinals: number[]; sources: string[]; codepoints: number} | undefined;
    const flush = () => {
        if (!current) return;
        groups.push({ordinals: current.ordinals, sources: current.sources});
        current = undefined;
    };
    for (const ordinal of missingOrdinals) {
        const source = sources[ordinal]!;
        const length = codepointLength(source.trim());
        const cost = (current ? 1 : 0) + length;
        if (!current || current.sources.length >= FREE_IMAGE_BACKUP_GROUP_MAX_ITEMS
            || current.codepoints + cost > FREE_IMAGE_BACKUP_GROUP_MAX_CODEPOINTS) {
            flush();
            current = {ordinals: [ordinal], sources: [source], codepoints: length};
        } else {
            current.ordinals.push(ordinal);
            current.sources.push(source);
            current.codepoints += cost;
        }
    }
    flush();
    return groups;
}

export function serializePackedImageChunk(sources: readonly string[]): string {
    return sources.map(source => source.trim()).join('\n');
}

export function parsePackedImageChunk(translated: unknown, expectedCount: number): string[] {
    if (typeof translated !== 'string' || !translated.trim()) {
        throw new PackedImageBatchAlignmentError();
    }
    const lines = translated.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
    if (lines.length !== expectedCount) {
        throw new PackedImageBatchAlignmentError();
    }
    return lines;
}

/** 先执行首块探测线路可用性与协议兼容性，成功后再以有界并发处理剩余块并按原顺序汇总。 */
export async function runProbedBoundedChunks<TChunk, TResult>(
    chunks: readonly TChunk[],
    concurrency: number,
    signal: AbortSignal,
    runChunk: (chunk: TChunk, chunkIndex: number, chunkSignal: AbortSignal) => Promise<readonly TResult[]>,
): Promise<TResult[]> {
    if (signal.aborted) throw abortErrorFromSignal(signal);
    if (chunks.length === 0) return [];
    const results = new Array<readonly TResult[]>(chunks.length);
    results[0] = await runChunk(chunks[0]!, 0, signal);
    if (signal.aborted) throw abortErrorFromSignal(signal);
    if (chunks.length === 1) return [...results[0]!];

    const controller = new AbortController();
    const onParentAbort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', onParentAbort, {once: true});
    let nextIndex = 1;
    let stopped = false;

    const worker = async () => {
        while (!stopped) {
            if (controller.signal.aborted) throw abortErrorFromSignal(controller.signal);
            const chunkIndex = nextIndex++;
            if (chunkIndex >= chunks.length) return;
            try {
                const value = await runChunk(chunks[chunkIndex]!, chunkIndex, controller.signal);
                if (controller.signal.aborted) throw abortErrorFromSignal(controller.signal);
                results[chunkIndex] = value;
            } catch (error) {
                stopped = true;
                if (!controller.signal.aborted) controller.abort(error);
                throw error;
            }
        }
    };

    try {
        const workerCount = Math.min(Math.max(1, Math.floor(concurrency)), chunks.length - 1);
        await Promise.all(Array.from({length: workerCount}, () => worker()));
        if (signal.aborted) throw abortErrorFromSignal(signal);
        return results.flat();
    } finally {
        signal.removeEventListener('abort', onParentAbort);
    }
}
