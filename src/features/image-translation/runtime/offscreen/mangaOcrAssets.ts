/**
 * @file src/features/image-translation/runtime/offscreen/mangaOcrAssets.ts
 * 文件职责：按固定上游版本加载、校验、按资产分类清理并缓存本地漫画识别模型，不上传漫画图片。
 * 主要内容：固定模型版本、尺寸和 SHA-256，并发读取并校验三份已缓存 OCR 模型，缺失时先通过 hasSufficientStorage 校验存储余量再串行流式下载（复用共享镜像排序策略），断流或损坏自动切换备用来源；下载失败抛出独立 `MangaModelAssetError` 并通过 `subscribeMangaDownloadState` 将 Worker 内实时下载状态同步回 Offscreen 诊断；失败或取消后迟到的缓存响应立即释放未读正文，复制后取消不再摘要且不误删有效缓存；支持按 ocr/inpainting/segmentation/all 细粒度清除与离线导入，删除会话期间暂缓新推理任务入队。
 * 模块边界：只处理模型数据文件，不加载远程代码、不执行 OCR、不读取用户配置；自动下载只含原 Apache-2.0 模型，可选 CTD 仅接受用户离线导入，不替其独立权重声明许可证；镜像与离线文件必须通过相同完整性校验，来源偏好不包含用户凭据。
 * 会话副本：所有原文件完成 SHA 校验和原始缓存写入后，仅识别模型按固定形状配方生成一次内存副本；正常和 CPU 重载共用同一路径，优化失败不删除有效原缓存或重新下载，状态/离线导入仍表示原文件。
 */
import {hasSufficientStorage} from '@/src/core/edge-ai/storageBudget';
import {modelDownloadSources} from '@/src/platform/http/modelDownloads';
import {cancelUnreadResponseBody} from '@/src/platform/http/runtime';
import {
    isOrtFlatBufferModel,
    selectRecognitionModel,
    V5_EN_DICT_ASSET,
    V5_EN_INT8_REC_ASSET,
    V6_ONNX_DET_ASSET,
    V6_ONNX_REC_ASSET,
    type SelectedRecognitionModel,
} from '../../ocr/modelRouter';
import {optimizeVerifiedMangaRecognition} from '../../ocr/mangaRecognitionShapes';

export {V5_EN_DICT_ASSET, V5_EN_INT8_REC_ASSET, V6_ONNX_DET_ASSET, V6_ONNX_REC_ASSET};

const ROOT = 'https://huggingface.co/snowfluke/ppu-paddle-ocr-models/resolve/bf1d5edb0335d3262be7caf13f766ba274b4cadd/';
export const MANGA_OCR_CACHE = 'fluent-read-manga-ocr-v1';
export const MANGA_OCR_ASSETS = [
    {key: 'detection', path: 'detection/PP-OCRv6_small_det.onnx', bytes: 9880512,
        sha256: 'd73e0058b7a8086bbd57f3d10b8bcd4ff95363f67e06e2762b5e814fe9c9410e'},
    {key: 'recognition', path: 'recognition/PP-OCRv6_small_rec.onnx', bytes: 21159378,
        sha256: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634'},
    {key: 'charactersDictionary', path: 'recognition/ppocrv6_dict.txt', bytes: 74948,
        sha256: '41557512862dfe31970cf22407742b629725461dd84c0d8771bde9c87c2202c8'},
] as const;
export const MANGA_OCR_MODEL_BYTES = MANGA_OCR_ASSETS.reduce((sum, asset) => sum + asset.bytes, 0);
export const MANGA_INPAINT_ASSET = {
    url: 'https://huggingface.co/ogkalu/lama-manga-onnx-dynamic/resolve/ee4ed4a8447b6730fc41d34f90876b6c48af925a/lama-manga-dynamic.onnx',
    bytes: 206291843, sha256: 'de31ffa5ba26916b8ea35319f6c12151ff9654d4261bccf0583a69bb095315f9',
};
/** 可选用户导入模型；url 仅为缓存身份，加载器绝不请求该地址。 */
export const MANGA_TEXT_SEGMENTATION_ASSET = {
    file: 'comictextdetector.pt.onnx',
    url: 'https://github.com/zyddnys/manga-image-translator/releases/download/beta-0.3/comictextdetector.pt.onnx',
    bytes: 94669756, sha256: '1a86ace74961413cbd650002e7bb4dcec4980ffa21b2f19b86933372071d718f',
} as const;

/** 模型下载或资源完整性错误不代表硬件 GPU 故障，不能触发回退 CPU 重试。 */
export class MangaModelAssetError extends Error { override name = 'MangaModelAssetError'; }

export function assertMangaOcrActive(signal?: AbortSignal): void {
    if (signal?.aborted) throw new DOMException('漫画识别已取消', 'AbortError');
}

/** 后台状态消息保留跨版本来源类型；下载策略始终自动选择。 */
export type MangaModelSource = 'auto' | 'official' | 'mirror';
export interface MangaDownloadState {phase:'downloading'|'verifying'|'error'|'paused';file:string;loaded:number;total:number;source:string}
let download: MangaDownloadState | undefined;
let downloadOwner: number | undefined;
let nextDownloadRequest = 0, latestDownloadRequest = 0;
let removal: Promise<void> | undefined;
const downloadListeners = new Set<(state?: MangaDownloadState) => void>();

function emitDownloadState(): void {
    const snapshot = download ? {...download} : undefined;
    for (const listener of downloadListeners) listener(snapshot);
}

/** Worker 内下载状态通过轻量订阅同步回 Offscreen 诊断，不共享模型字节。 */
export function subscribeMangaDownloadState(listener: (state?: MangaDownloadState) => void): () => void {
    downloadListeners.add(listener);
    return () => { downloadListeners.delete(listener); };
}

/** 删除只阻止新任务入队，已入队的工作仍由各自运行时完成，不中止其他调用方。 */
export function withMangaModelAdmission<T>(operation: () => Promise<T>): Promise<T> {
    // 等待恢复的微任务运行前可能已开始下一次删除，入队时必须重新检查当前边界。
    return removal ? removal.then(() => withMangaModelAdmission(operation)) : operation();
}

/** 同一模块实例的两个会话队列共用串行 FIFO 删除边界；并发删除不同模型依次执行，失败也须开放后续任务。 */
export function withMangaModelRemoval(operation: () => Promise<void>): Promise<void> {
    const next = removal
        ? removal.then(operation)
        : Promise.resolve().then(operation);
    const tail = next.then(() => undefined, () => undefined).finally(() => {
        if (removal === tail) removal = undefined;
    });
    removal = tail;
    return next;
}
async function downloadAsset(url:string,asset:{bytes:number;sha256:string},owner:number,signal?:AbortSignal,onProgress?:(bytes:number)=>void):Promise<ArrayBuffer> {
    // 同一公开加载请求的多个文件和备用来源共享身份，旧请求进入下一文件也不能夺回新请求的快照。
    if (owner > latestDownloadRequest) {latestDownloadRequest = owner;downloadOwner = owner;}
    // 下载策略由资源服务自动决定，历史手动来源设置不能干预后续下载和校验回退。
    const sources=modelDownloadSources(url);
    let failure:unknown;
    for(const source of sources){
        assertMangaOcrActive(signal);
        const controller=new AbortController();let timeout:ReturnType<typeof setTimeout>;
        const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});
        const arm=()=>{clearTimeout(timeout);timeout=setTimeout(abort,20_000);};
        const state:MangaDownloadState={phase:'downloading',file:url.split('/').pop()!,loaded:0,total:asset.bytes,source:new URL(source).host};
        if (downloadOwner === owner) {download = state; emitDownloadState();}
        onProgress?.(0);
        try {
            arm();const response=await fetch(source,{signal:controller.signal,credentials:'omit',referrerPolicy:'no-referrer'});
            if(!response.ok){cancelUnreadResponseBody(response);throw new Error(`漫画模型下载失败 (${response.status})`);}
            let buffer:ArrayBuffer;
            const reader=response.body?.getReader();
            if(reader){
                const complete=new Uint8Array(asset.bytes);let received=0,lastEmittedPercent=0;
                try {
                    while(true){arm();const chunk=await reader.read();if(chunk.done)break;
                        received+=chunk.value.length;if(received>asset.bytes)throw new Error('漫画识别模型文件不完整，请重试');
                        complete.set(chunk.value,received-chunk.value.length);state.loaded=received;onProgress?.(received);
                        const nextPercent=Math.floor(received*100/asset.bytes);
                        if(downloadOwner===owner&&nextPercent!==lastEmittedPercent){lastEmittedPercent=nextPercent;emitDownloadState();}
                    }
                    if(received!==asset.bytes)throw new Error('漫画识别模型文件不完整，请重试');buffer=complete.buffer;
                } finally {void reader.cancel().catch(()=>undefined);reader.releaseLock();}
            }else buffer=await response.arrayBuffer();
            clearTimeout(timeout!);assertMangaOcrActive(signal);state.phase='verifying';
            if (downloadOwner === owner) emitDownloadState();
            const verified=await verifiedArrayBuffer(buffer,asset);assertMangaOcrActive(signal);
            // 成功的单个文件不撤销同一请求后续文件的发布资格；删除或更新请求才撤销资格。
            if (downloadOwner === owner) {download=undefined; emitDownloadState();}
            return verified;
        }catch(error){failure=error;if(signal?.aborted){state.phase='paused';if(downloadOwner===owner)emitDownloadState();assertMangaOcrActive(signal);}}
        finally{clearTimeout(timeout!);controller.abort();signal?.removeEventListener('abort',abort);}
    }
    if (downloadOwner === owner && download) {download.phase='error'; emitDownloadState();}
    throw new MangaModelAssetError('漫画模型下载未完成，请重试或导入已下载文件',{cause:failure});
}

const VERIFIED_SHA256_HEADER = 'X-FluentRead-Verified-Sha256';

function createVerifiedModelResponse(buffer: ArrayBuffer, asset: {bytes: number; sha256: string}): Response {
    return new Response(buffer, {
        headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(asset.bytes),
            [VERIFIED_SHA256_HEADER]: asset.sha256,
        },
    });
}

/** 文件名、尺寸、哈希都匹配后才写入，浏览器选择的文件从不上传。 */
export async function importMangaModel(file:File):Promise<void> {
    const snapshot = download, owner = downloadOwner;
    const optionalEn = [V5_EN_INT8_REC_ASSET, V5_EN_DICT_ASSET].find(entry => entry.path.endsWith('/' + file.name));
    const asset=MANGA_OCR_ASSETS.find(asset=>asset.path.split('/').pop()===file.name);
    const metadata=asset??optionalEn??(file.name==='lama-manga-dynamic.onnx'?MANGA_INPAINT_ASSET:file.name===MANGA_TEXT_SEGMENTATION_ASSET.file?MANGA_TEXT_SEGMENTATION_ASSET:undefined);
    if(!metadata||file.size!==metadata.bytes)throw new Error('请选择配套的漫画模型文件');
    const buffer=await verifiedArrayBuffer(await file.arrayBuffer(),metadata);
    await (await caches.open(MANGA_OCR_CACHE)).put('path' in metadata?ROOT+metadata.path:metadata.url,createVerifiedModelResponse(buffer,metadata));
    if (download === snapshot && downloadOwner === owner && snapshot?.file === file.name && ['paused','error'].includes(snapshot.phase)) {
        download=undefined;downloadOwner=undefined;
    }
}

/** 缺失是正常的可选能力；损坏、缓存故障和取消保留原错误，既不删文件也不下载替代。 */
export async function loadMangaTextSegmentationAsset(signal?:AbortSignal):Promise<ArrayBuffer|undefined> {
    assertMangaOcrActive(signal);
    const cache=await caches.open(MANGA_OCR_CACHE);assertMangaOcrActive(signal);
    const cached=await cache.match(MANGA_TEXT_SEGMENTATION_ASSET.url);
    if(!cached){assertMangaOcrActive(signal);return;}
    try{
        const bytes=await verifiedBuffer(cached,MANGA_TEXT_SEGMENTATION_ASSET,signal);
        assertMangaOcrActive(signal);return bytes;
    }catch(error){assertMangaOcrActive(signal);throw error;}
}

async function verifiedBuffer(response: Response, asset: {bytes: number; sha256: string}, signal?: AbortSignal): Promise<ArrayBuffer> {
    if (signal?.aborted) {cancelUnreadResponseBody(response);assertMangaOcrActive(signal);}
    if (!response.ok) {cancelUnreadResponseBody(response);throw new Error(`漫画识别模型下载失败 (${response.status})`);}
    const buffer = await response.arrayBuffer();
    assertMangaOcrActive(signal);
    // 仅信任经本模块写入时完整 SHA-256 校验过的 CacheStorage 收据头；旧缓存或无头响应仍完整复算哈希。
    if (response.headers?.get(VERIFIED_SHA256_HEADER) === asset.sha256 && buffer.byteLength === asset.bytes) {
        return buffer;
    }
    return verifiedArrayBuffer(buffer,asset);
}

async function verifiedArrayBuffer(buffer:ArrayBuffer,asset:{bytes:number;sha256:string}):Promise<ArrayBuffer> {
    if (buffer.byteLength !== asset.bytes) throw new Error('漫画识别模型文件不完整，请重试');
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    if (hash !== asset.sha256) throw new Error('漫画识别模型校验失败，请重试');
    return buffer;
}

async function assertMangaStorageBudget(
    requiredBytes: number,
    estimateStorage: () => Promise<StorageEstimate>,
    signal?: AbortSignal,
): Promise<void> {
    assertMangaOcrActive(signal);
    const estimate = await estimateStorage().catch(() => undefined);
    assertMangaOcrActive(signal);
    if (!hasSufficientStorage(estimate, requiredBytes)) {
        throw new DOMException('漫画模型存储空间不足', 'QuotaExceededError');
    }
}

export async function loadMangaInpaintAsset(signal?: AbortSignal,onProgress?:(bytes:number)=>void): Promise<ArrayBuffer> {
    assertMangaOcrActive(signal);
    const owner = ++nextDownloadRequest;
    const cache = await caches.open(MANGA_OCR_CACHE), asset = MANGA_INPAINT_ASSET;
    assertMangaOcrActive(signal);
    const cached = await cache.match(asset.url);
    if (cached) {
        try {const buffer = await verifiedBuffer(cached, asset, signal); assertMangaOcrActive(signal); return buffer;}
        catch (error) {assertMangaOcrActive(signal); await cache.delete(asset.url);}
    }
    if (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function') {
        await assertMangaStorageBudget(asset.bytes, () => navigator.storage.estimate(), signal);
    }
    const buffer = await downloadAsset(asset.url,asset,owner,signal,onProgress);
    assertMangaOcrActive(signal); await cache.put(asset.url, createVerifiedModelResponse(buffer,asset));
    return buffer;
}

async function loadOcrAssetSubset(
    assets: readonly (typeof MANGA_OCR_ASSETS)[number][],
    signal?: AbortSignal,
    onProgress?: (percent: number) => void,
): Promise<Record<string, ArrayBuffer>> {
    assertMangaOcrActive(signal);
    const owner = ++nextDownloadRequest;
    const cache = await caches.open(MANGA_OCR_CACHE);
    assertMangaOcrActive(signal);
    const cachedBuffers = await Promise.all(assets.map(async asset => {
        const url = ROOT + asset.path;
        const cached = await cache.match(url);
        if (!cached) return undefined;
        try { return await verifiedBuffer(cached, asset, signal); }
        catch { assertMangaOcrActive(signal); await cache.delete(url); return undefined; }
    }));
    const model: Record<string, ArrayBuffer> = {};
    const totalBytes = assets.reduce((sum, asset) => sum + asset.bytes, 0);
    let completed = 0;
    let lastPercent = -1;
    let checkedStorageBudget = false;
    const missingBytes = assets.reduce((sum, asset, index) => sum + (cachedBuffers[index] ? 0 : asset.bytes), 0);
    const report = (percent: number) => {if (percent !== lastPercent) {lastPercent = percent; onProgress?.(percent);}};
    for (let index = 0; index < assets.length; index++) {
        assertMangaOcrActive(signal);
        const asset = assets[index];
        let buffer = cachedBuffers[index];
        if (!buffer) {
            if (!checkedStorageBudget) {
                checkedStorageBudget = true;
                if (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function') {
                    await assertMangaStorageBudget(missingBytes, () => navigator.storage.estimate(), signal);
                }
            }
            const url = ROOT + asset.path;
            buffer = await downloadAsset(url, asset, owner, signal, bytes => report(Math.min(99, Math.floor((completed + bytes) * 100 / totalBytes))));
            assertMangaOcrActive(signal);
            await cache.put(url, createVerifiedModelResponse(buffer, asset));
        }
        model[asset.key] = buffer;
        completed += asset.bytes;
        report(Math.floor(completed * 100 / totalBytes));
    }
    assertMangaOcrActive(signal);
    return model;
}

export async function loadMangaOcrAssets(signal?: AbortSignal, onProgress?: (percent: number) => void) {
    const model = await loadOcrAssetSubset(MANGA_OCR_ASSETS, signal, onProgress);
    // 脱离缓存损坏/下载回退的 catch：配方不匹配必须报告，不能误删已校验的原模型；`.ort` FlatBuffer 跳过 JS protobuf 重写。
    if (!isOrtFlatBufferModel(model.recognition)) {
        model.recognition = optimizeVerifiedMangaRecognition(model.recognition, MANGA_OCR_ASSETS[1], signal);
    }
    return model;
}

/** 轻量检查 LaMa 修补模型是否已落盘缓存；仅在已缓存时允许后台预热，绝不触发投机下载。 */
export async function isMangaInpaintAssetCached(): Promise<boolean> {
    if (typeof caches === 'undefined') return false;
    const cache = await caches.open(MANGA_OCR_CACHE);
    const hit = await cache.match(MANGA_INPAINT_ASSET.url);
    if (hit) cancelUnreadResponseBody(hit);
    return Boolean(hit);
}

/** 轻量检查可选英文 INT8 识别模型与字典是否同时已落盘缓存；绝不触发网络下载。 */
export async function hasCachedEnInt8Model(): Promise<boolean> {
    if (typeof caches === 'undefined') return false;
    const cache = await caches.open(MANGA_OCR_CACHE);
    const [rec, dict] = await Promise.all([
        cache.match(V5_EN_INT8_REC_ASSET.url),
        cache.match(V5_EN_DICT_ASSET.url),
    ]);
    if (rec) cancelUnreadResponseBody(rec);
    if (dict) cancelUnreadResponseBody(dict);
    return Boolean(rec && dict);
}

/** 读取并严格校验可选英文 INT8 模型与字典；缺失或校验损坏时自动清理损坏项并返回 undefined 以供回退。 */
export async function loadOptionalEnInt8Assets(
    signal?: AbortSignal,
): Promise<{recognition: ArrayBuffer; charactersDictionary: ArrayBuffer} | undefined> {
    assertMangaOcrActive(signal);
    if (typeof caches === 'undefined') return undefined;
    const cache = await caches.open(MANGA_OCR_CACHE);
    assertMangaOcrActive(signal);
    const [recRes, dictRes] = await Promise.all([
        cache.match(V5_EN_INT8_REC_ASSET.url),
        cache.match(V5_EN_DICT_ASSET.url),
    ]);
    if (!recRes || !dictRes) {
        if (recRes) cancelUnreadResponseBody(recRes);
        if (dictRes) cancelUnreadResponseBody(dictRes);
        return undefined;
    }
    try {
        const [recognition, charactersDictionary] = await Promise.all([
            verifiedBuffer(recRes, V5_EN_INT8_REC_ASSET, signal),
            verifiedBuffer(dictRes, V5_EN_DICT_ASSET, signal),
        ]);
        assertMangaOcrActive(signal);
        return {recognition, charactersDictionary};
    } catch {
        assertMangaOcrActive(signal);
        await Promise.all([
            cache.delete(V5_EN_INT8_REC_ASSET.url),
            cache.delete(V5_EN_DICT_ASSET.url),
        ]);
        return undefined;
    }
}

/** 按源语言与可选英文 INT8 缓存状态选择识别模型；英文模型已缓存时仅加载检测模型与英文包，缺失或损坏时自动回退至 CJK+Latin v6。 */
export async function loadMangaOcrAssetsForLanguage(
    sourceLanguage?: string,
    options?: {detectedLatinOnly?: boolean; signal?: AbortSignal; onProgress?: (percent: number) => void},
): Promise<{
    detection: ArrayBuffer;
    recognition: ArrayBuffer;
    charactersDictionary: ArrayBuffer;
    selectedModel: SelectedRecognitionModel;
}> {
    assertMangaOcrActive(options?.signal);
    const wanted = selectRecognitionModel({
        sourceLanguage,
        hasEnModelCached: true,
        detectedLatinOnly: options?.detectedLatinOnly,
    });
    if (wanted.id === 'en-v5-int8') {
        const enAssets = await loadOptionalEnInt8Assets(options?.signal);
        if (enAssets) {
            const detection = await loadOcrAssetSubset([MANGA_OCR_ASSETS[0]], options?.signal, options?.onProgress);
            return {
                detection: detection.detection,
                recognition: enAssets.recognition,
                charactersDictionary: enAssets.charactersDictionary,
                selectedModel: wanted,
            };
        }
    }
    const base = await loadMangaOcrAssets(options?.signal, options?.onProgress);
    return {
        detection: base.detection,
        recognition: base.recognition,
        charactersDictionary: base.charactersDictionary,
        selectedModel: selectRecognitionModel({
            sourceLanguage,
            hasEnModelCached: false,
            detectedLatinOnly: options?.detectedLatinOnly,
        }),
    };
}

export async function mangaOcrModelStatus(externalDownload?: MangaDownloadState): Promise<{ready: boolean; bytes: number; inpaintingReady: boolean; segmentationReady:boolean; source:'auto'; download?:MangaDownloadState}> {
    const cache = await caches.open(MANGA_OCR_CACHE);
    const responses = await Promise.all(MANGA_OCR_ASSETS.map(asset => cache.match(ROOT + asset.path)));
    const bytes = responses.reduce((sum, response, index) => sum + (response ? MANGA_OCR_ASSETS[index].bytes : 0), 0);
    const [enRec, enDict, inpaintHit, segHit] = await Promise.all([
        cache.match(V5_EN_INT8_REC_ASSET.url),
        cache.match(V5_EN_DICT_ASSET.url),
        cache.match(MANGA_INPAINT_ASSET.url),
        cache.match(MANGA_TEXT_SEGMENTATION_ASSET.url),
    ]);
    for (const response of [...responses, enRec, enDict, inpaintHit, segHit]) {
        if (response) cancelUnreadResponseBody(response);
    }
    const optionalEnBytes = (enRec ? V5_EN_INT8_REC_ASSET.bytes : 0) + (enDict ? V5_EN_DICT_ASSET.bytes : 0);
    const inpaintingReady = !!inpaintHit;
    const segmentationReady = !!segHit;
    // 设置页的离线导入与 Offscreen/Worker 属于不同模块实例，共享缓存后解除旧的暂停/失败提示。
    let activeDownload = download ?? externalDownload;
    if (activeDownload && ['paused','error'].includes(activeDownload.phase)) {
        const index = MANGA_OCR_ASSETS.findIndex(asset => asset.path.endsWith('/' + activeDownload!.file));
        if (index >= 0 ? !!responses[index] : activeDownload.file === 'lama-manga-dynamic.onnx' && inpaintingReady) {
            if (download === activeDownload) {download = undefined;downloadOwner = undefined;}
            activeDownload = undefined;
        }
    }
    return {ready: bytes === MANGA_OCR_MODEL_BYTES, bytes: bytes + optionalEnBytes + (inpaintingReady ? MANGA_INPAINT_ASSET.bytes : 0)+(segmentationReady?MANGA_TEXT_SEGMENTATION_ASSET.bytes:0), inpaintingReady,segmentationReady,source:'auto',...(activeDownload?{download:{...activeDownload}}:{})};
}

export type MangaModelAssetKind = 'ocr' | 'inpainting' | 'segmentation' | 'all';

/** 按资产种类精确清理漫画模型缓存，保留其他未被选中删除的模型权重。 */
export async function removeMangaModelAsset(kind: MangaModelAssetKind): Promise<void> {
    if (kind === 'all') {
        await removeMangaOcrAssets();
        return;
    }
    const owner = downloadOwner;
    const cache = await caches.open(MANGA_OCR_CACHE);
    if (kind === 'ocr') {
        await Promise.all([
            ...MANGA_OCR_ASSETS.map(asset => cache.delete(ROOT + asset.path)),
            cache.delete(V5_EN_INT8_REC_ASSET.url),
            cache.delete(V5_EN_DICT_ASSET.url),
        ]);
        if (downloadOwner === owner && download && MANGA_OCR_ASSETS.some(asset => asset.path.endsWith('/' + download!.file))) {
            download = undefined;
            downloadOwner = undefined;
            emitDownloadState();
        }
        return;
    }
    if (kind === 'inpainting') {
        await cache.delete(MANGA_INPAINT_ASSET.url);
        if (downloadOwner === owner && download?.file === 'lama-manga-dynamic.onnx') {
            download = undefined;
            downloadOwner = undefined;
            emitDownloadState();
        }
        return;
    }
    await cache.delete(MANGA_TEXT_SEGMENTATION_ASSET.url);
}

export async function removeMangaOcrAssets(): Promise<void> {
    const owner = downloadOwner;
    await caches.delete(MANGA_OCR_CACHE);
    if (downloadOwner === owner) {download=undefined;downloadOwner=undefined;emitDownloadState();}
}
