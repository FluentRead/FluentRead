/**
 * @file src/features/image-translation/runtime/offscreen/mangaInferenceClient.ts
 * 文件职责：在 Offscreen 外部看守独立漫画推理 Worker，隔离 GPU 初始化挂起与原生推理阻塞。
 * 主要内容：串行请求和真实阶段转发；取消立即结束调用方等待，已开始的模型准备继续暖机，推理发送协作取消消息并在及时中止时保留温热 Worker，仅在收尾超时时硬终止；错误、超时与硬终止清空全部端口，CPU 回退重建时保留逻辑端口并在推理成功时恢复对应端口，复用共享并行预算；可选缓存分割先准备再按次借读有界 RGBA，由消息克隆快照，缩放与张量构造归 Worker；CPU 重试重新核对原图归属，分割端口独立三分钟空闲释放，旧消息不能影响新请求；按次物化的独占输入（识别位图、修补图像张量）转移所有权而非克隆，重试重新物化，未送达位图由客户端关闭。
 * 后端选择：CPU 偏好从首次消息采用单线程 WASM 与 CPU 超时预算；偏好变化在串行边界重建 Worker，保留逻辑端口；仅记录当前阶段、Worker 内模型下载快照和最近成功会话的执行提供程序，不记录图片或文字；模型下载错误与准备阶段超时不触发误判回退 CPU，LaMa GPU 冷初始化允许 45 秒。
 * 模块边界：不处理图片像素、不下载模型、不操作宿主页；静态 Worker 只读取同源缓存和包内代码。
 */
import {getCachedMirrorProbeResults} from '@/src/core/edge-ai/mirrorPolicy';
import type {EdgeMirrorProbeResult, EdgeMirrorSourcePreference} from '@/src/core/edge-ai/types';
import {getSharedModelMirrorPreferences} from '@/src/platform/http/modelDownloads';
import {withLocalInferenceBudget} from '@/src/shared/onnx/resources';
import {sharedLocalModelResidency, type LocalModelResidencyCoordinator} from '@/src/shared/onnx/modelResidency';
import {isOnnxJspiUnsupportedError} from '@/src/shared/onnx/wasmBinary';
import {resolveExtensionAssetUrl} from '@/src/shared/onnx/workerHelpers';
import {MangaModelAssetError, withMangaModelAdmission, type MangaDownloadState} from './mangaOcrAssets';
import type {MangaOcrPage} from '../../ocr/mangaBubbles';
import {isImageTextSegmentationSource,type ImageTextSegmentationSource} from '../../ocr/imageTextSegmentation';
export {MangaModelAssetError};
export interface MangaPatch {image: Float32Array; mask: Float32Array; width: number; height: number}
export interface MangaApplyPatchPayload {
    pixels: Uint8ClampedArray;
    width: number;
    region: import('../../core/mangaRegions').MangaRegion;
    mapping: {
        patch: MangaPatch;
        left: number;
        top: number;
        sourceWidth: number;
        sourceHeight: number;
        contentWidth: number;
        contentHeight: number;
        alpha?: number;
        protection?: import('../../inpainting/mangaAlphaProtection').MangaAlphaProtection;
        maskedBoxes?: Array<{x0: number; y0: number; x1: number; y1: number}>;
        maskedSpans?: Array<number[] | undefined>;
    };
    output: Float32Array;
}

export interface MangaMirrorSyncState {
    readonly preference: EdgeMirrorSourcePreference;
    readonly customMirrorUrl: string;
    readonly probes: readonly EdgeMirrorProbeResult[];
}

export type MangaInferenceProgress = (stage: 'preparing' | 'initializing' | 'recognizing', percent?: number) => void;
export type MangaInferenceRequest = {type: 'prepare-ocr' | 'recognize' | 'prepare-inpaint' | 'inpaint' | 'apply-patch' | 'dispose-ocr' | 'dispose-inpaint' | 'prepare-seg' | 'segment' | 'dispose-seg' | 'cancel' | 'sync-mirror'; image?: string; bitmap?: ImageBitmap; patch?: MangaPatch; applyPatch?: MangaApplyPatchPayload; profile?: 'manga' | 'image'; sourceLanguage?: string; mangaParagraphGapEvidence?:true; source?:ImageTextSegmentationSource; mirrorState?: MangaMirrorSyncState; transferInputs?: boolean};
export type MangaInferenceMessage = MangaInferenceRequest & {requestId: number; cpu: boolean};
export interface MangaInferenceResponse {requestId: number; stage?: Parameters<MangaInferenceProgress>[0]; percent?: number; executionProviders?: Array<'webgpu' | 'wasm'>; download?: MangaDownloadState | null; success?: boolean; aborted?: boolean; result?: MangaOcrPage | Float32Array | Uint8Array | Uint8ClampedArray | boolean; error?: string; errorKind?:'protocol'|'execution'|'asset'}
export interface MangaInferenceDiagnostics {
    preference: 'auto' | 'cpu';
    cpuFallback: boolean;
    stage: Parameters<MangaInferenceProgress>[0] | 'idle' | 'completed' | 'canceled' | 'error';
    executionProviders: Array<'webgpu' | 'wasm'>;
}

/** 协议/缓存完整性错误不能被误判为 GPU 故障后重复读取或分配输入。 */
export class MangaSegmentationProtocolError extends Error { override name='MangaSegmentationProtocolError'; }

const CANCEL_DRAIN_MS = 1_500;
const WARM_IDLE_MS = 180_000;

function snapshotMirrorState(): MangaMirrorSyncState {
    const {preference, customMirrorUrl} = getSharedModelMirrorPreferences();
    return {
        preference,
        customMirrorUrl,
        probes: getCachedMirrorProbeResults(),
    };
}

export function mangaExtensionUrl(path: string): string {
    return resolveExtensionAssetUrl(path, () => self.location.href);
}

export interface MangaInferenceClientOptions {
    readonly engineId?: string;
    readonly residency?: LocalModelResidencyCoordinator;
}

export function createMangaInferenceClient(createWorker: () => Worker, options?: MangaInferenceClientOptions) {
    const residency = options?.residency;
    const engineId = options?.engineId;
    const evictResidentWorker = () => { terminate(); cpu = false; };
    type QueueLane = 'ocr' | 'inpaint';
    type QueueWaiter = {start(): void; cancel(): void};
    const ocrQueue: QueueWaiter[] = [];
    const inpaintQueue: QueueWaiter[] = [];
    let queueBusy = false;
    let consecutiveInpaint = 0;
    let worker: Worker | undefined, cpu = false, sequence = 0;
    let preference: 'auto' | 'cpu' = 'auto';
    let workerPreference: 'auto' | 'cpu' = 'auto';
    let stage: MangaInferenceDiagnostics['stage'] = 'idle';
    let executionProviders: MangaInferenceDiagnostics['executionProviders'] = [];
    let downloadState: MangaDownloadState | undefined;
    let active: {reject(error: Error): void} | undefined;
    let generation = 0;
    let warmIdle: ReturnType<typeof setTimeout> | undefined;
    let orphanWarm = false;
    let segIdle:ReturnType<typeof setTimeout>|undefined,segEpoch=0;
    const ports = new Set<string>();
    function laneOf(type: MangaInferenceRequest['type']): QueueLane {
        return type === 'prepare-ocr' || type === 'recognize' || type === 'dispose-ocr' ? 'ocr' : 'inpaint';
    }
    function schedule<T>(lane: QueueLane, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
        if (signal?.aborted) return Promise.reject(new DOMException('漫画处理已取消', 'AbortError'));
        const run = (): Promise<T> => Promise.resolve().then(operation).finally(() => {
            const hasInpaint = inpaintQueue.length > 0;
            const hasOcr = ocrQueue.length > 0;
            if (!hasInpaint && !hasOcr) { queueBusy = false; return; }
            const preferInpaint = hasInpaint && (!hasOcr || consecutiveInpaint < 3);
            consecutiveInpaint = preferInpaint && hasOcr ? consecutiveInpaint + 1 : 0;
            (preferInpaint ? inpaintQueue : ocrQueue).shift()!.start();
        });
        if (!queueBusy) {
            queueBusy = true;
            return run();
        }
        return new Promise<T>((resolve, reject) => {
            const queue = lane === 'inpaint' ? inpaintQueue : ocrQueue;
            const waiter: QueueWaiter = {
                start() {
                    signal?.removeEventListener('abort', waiter.cancel);
                    void run().then(resolve, reject);
                },
                cancel() {
                    queue.splice(queue.indexOf(waiter), 1);
                    reject(new DOMException('漫画处理已取消', 'AbortError'));
                },
            };
            queue.push(waiter);
            signal?.addEventListener('abort', waiter.cancel, {once: true});
        });
    }
    function clearSegIdle(){clearTimeout(segIdle);segIdle=undefined;segEpoch++;}
    function clearWarmIdle() { clearTimeout(warmIdle); warmIdle = undefined; }
    function admitted<T>(owner:number,operation:()=>Promise<T>):Promise<T>{
        return withMangaModelAdmission(()=>{
            if(owner!==generation)throw new DOMException('漫画处理已取消','AbortError');
            return operation();
        });
    }
    function terminate(reason?: Error) {
        clearWarmIdle();
        clearSegIdle();
        ports.clear();
        orphanWarm = false;
        const currentActive = active;
        active = undefined;
        const current = worker;
        worker = undefined;
        executionProviders = [];
        if (residency && engineId) residency.markDisposed(engineId);
        current?.terminate();
        currentActive?.reject(reason ?? new Error('本地推理 Worker 已终止'));
    }
    function keepSegWarm(){
        clearSegIdle();const current=worker,epoch=segEpoch;
        if(!current||!ports.has('seg'))return;
        segIdle=setTimeout(()=>{
            const result=schedule('inpaint',()=>withLocalInferenceBudget(async()=>{
                if(worker!==current||segEpoch!==epoch)return;
                ports.delete('seg');await attempt<void>({type:'dispose-seg'});
                if(!ports.size){terminate();cpu=false;}
            }));
            // 无调用方的定时释放故障仍报告；attempt 已硬终止失败 owner，不保留失效会话。
            void result.catch(error=>console.warn('图片分割空闲释放失败',error));
        },WARM_IDLE_MS);
    }
    function keepWarm(current: Worker) {
        if (!orphanWarm || ports.size || worker !== current) return;
        clearWarmIdle();
        warmIdle = setTimeout(() => {
            // 新任务会在启动时清除此计时器；过期回调不得关闭另一代 Worker。
            if (worker === current && !active && !ports.size) { terminate(); cpu = false; }
        }, WARM_IDLE_MS);
    }
    function attempt<T>(message: MangaInferenceRequest, signal?: AbortSignal, progress?: MangaInferenceProgress, owned = false): Promise<T> {
        if (signal?.aborted) return Promise.reject(new DOMException('漫画处理已取消', 'AbortError'));
        clearWarmIdle();
        if (!worker) { cpu = cpu || preference === 'cpu'; workerPreference = preference; }
        const current = worker ??= createWorker(), requestId = ++sequence;
        if (ports.has('seg') && !segIdle) keepSegWarm();
        if (!message.type.startsWith('dispose')) stage = message.type.startsWith('prepare') ? 'preparing' : 'initializing';
        return new Promise<T>((resolve, reject) => {
            const releaseResidency = residency && engineId ? residency.acquire(engineId, evictResidentWorker) : undefined;
            let timeout: ReturnType<typeof setTimeout>;
            let drain: ReturnType<typeof setTimeout> | undefined;
            let canceled = false, settled = false, cancelPosted = false;
            let currentStage: Parameters<MangaInferenceProgress>[0] | undefined;
            const postCancelAndDrain = () => {
                if (cancelPosted) return;
                cancelPosted = true;
                try { current.postMessage({type: 'cancel', requestId, cpu}); }
                catch { /* 取消通知发送失败时，仍由收尾看守在期限后硬终止。 */ }
                drain = setTimeout(() => finish(undefined, true), CANCEL_DRAIN_MS);
            };
            function watch(ms: number) {
                clearTimeout(timeout);
                timeout = setTimeout(() => finish(
                    currentStage === 'preparing'
                        ? new MangaModelAssetError('漫画模型下载超时，请检查网络后重试或导入已下载文件')
                        : new Error('漫画推理超时，已停止以保护浏览器性能'),
                    true,
                ), ms);
            }
            function finish(error?: Error, reset = false, result?: T) {
                if (settled) return;
                settled = true;
                clearTimeout(timeout); clearTimeout(drain); signal?.removeEventListener('abort', abort);
                current.onmessage = null; current.onerror = null; active = undefined;
                if (reset) terminate();
                else {
                    // prepare 的成功回复与调用方拿到端口之间，也可能发生取消或销毁。
                    if (canceled || message.type.startsWith('prepare')) orphanWarm = true;
                    if (!canceled) {
                        if (message.type === 'recognize') ports.add('ocr');
                        if (message.type === 'inpaint') ports.add('inpaint');
                    }
                    if(message.type==='prepare-seg'&&result===true||message.type==='segment'){ports.add('seg');keepSegWarm();}
                    keepWarm(current);
                }
                releaseResidency?.();
                if (canceled) error = new DOMException('漫画处理已取消', 'AbortError');
                if (!message.type.startsWith('dispose')) stage = canceled ? 'canceled' : error ? 'error' : 'completed';
                error ? reject(error) : resolve(result as T);
            }
            const abort = () => {
                canceled = true;
                stage = 'canceled';
                // prepare 没有页面推理，且推理请求处于 preparing 下载阶段时也不硬杀正在下载的模型；原有阶段看守仍生效。
                // 外层 request() 已通过 signal 监听器立即向调用方 reject AbortError，此处仅保活后台预热下载。
                // 推理优先通过协作取消提前结束，仅在单次原生内核无法及时响应时回退硬终止。
                if (!message.type.startsWith('prepare') && currentStage !== 'preparing') {
                    postCancelAndDrain();
                }
            };
            active = {reject: error => finish(error, true)};
            current.onmessage = (event: MessageEvent<MangaInferenceResponse>) => {
                if (settled || worker !== current || event.data?.requestId !== requestId) return;
                const response = event.data;
                if (response.download !== undefined) {
                    downloadState = response.download ? {...response.download} : undefined;
                    return;
                }
                if (response.executionProviders) {
                    executionProviders = response.executionProviders.filter(value => value === 'webgpu' || value === 'wasm');
                    if (!response.stage && response.success === undefined) return;
                }
                if (response.stage) {
                    currentStage = response.stage;
                    if (!canceled) stage = response.stage;
                    else if (!message.type.startsWith('prepare') && response.stage !== 'preparing') {
                        postCancelAndDrain();
                    }
                    // 下载是网络等待；不能因为大模型超过 15 秒就误判为 GPU 挂起并重复下载。LaMa 约 197 MB，冷启动着色器编译允许 45 秒。
                    const gpuInitTimeoutMs = message.type === 'prepare-inpaint' || message.type === 'inpaint' ? 45_000 : 15_000;
                    watch(response.stage === 'preparing' ? 120_000 : cpu ? 120_000 : response.stage === 'initializing' ? gpuInitTimeoutMs : 60_000);
                    if (!canceled) progress?.(response.stage, response.percent); return;
                }
                const segmentation=message.type==='segment'||message.type==='prepare-seg';
                if(response.success&&segmentation&&!(message.type==='prepare-seg'?typeof response.result==='boolean':response.result instanceof Uint8Array&&response.result.length===1024*1024&&response.result.byteOffset===0&&response.result.buffer instanceof ArrayBuffer&&response.result.byteLength===response.result.buffer.byteLength)){
                    finish(new MangaSegmentationProtocolError('图片分割返回值无效'),true);return;
                }
                const aborted = canceled && response.aborted === true;
                const isAssetError = !response.success && response.errorKind === 'asset';
                const error = response.success ? undefined
                    : response.errorKind === 'protocol' ? new MangaSegmentationProtocolError(response.error || '图片分割协议错误')
                    : isAssetError ? new MangaModelAssetError(response.error || '漫画模型下载未完成，请重试或导入已下载文件')
                    : new Error(response.error || '漫画推理失败');
                finish(error, !response.success && !aborted && !isAssetError, response.result as T);
            };
            current.onerror = event => { if (worker === current) finish(new Error(event.message || '漫画推理 Worker 已停止'), true); };
            signal?.addEventListener('abort', abort, {once: true});
            watch(message.type.startsWith('dispose') ? 10_000 : cpu || message.type.startsWith('prepare') ? 120_000 : 60_000);
            // RGBA 原图与未按次物化的 GPU 请求必须保留克隆快照；仅当调用方通过 materialize 或 transferInputs 显式移交所有权、或已锁定 CPU 一次性 inpaint patch.image、或纯计算 apply-patch 缓冲时零拷贝转移。
            const isTransferableFullBuffer = (view: ArrayBufferView): view is ArrayBufferView & {buffer: ArrayBuffer} =>
                view.byteOffset === 0 && view.buffer instanceof ArrayBuffer && view.byteLength === view.buffer.byteLength;
            const callerOwns = owned || message.transferInputs === true;
            const transferList: Transferable[] = [];
            if (owned && message.bitmap) transferList.push(message.bitmap);
            if (callerOwns && message.type === 'segment' && message.source?.pixels instanceof Uint8ClampedArray && isTransferableFullBuffer(message.source.pixels)) {
                transferList.push(message.source.pixels.buffer);
            }
            if ((callerOwns || cpu)
                && message.type === 'inpaint'
                && message.patch?.image instanceof Float32Array) {
                if (isTransferableFullBuffer(message.patch.image)) {
                    transferList.push(message.patch.image.buffer);
                }
                if (message.patch.mask instanceof Float32Array && isTransferableFullBuffer(message.patch.mask)) {
                    transferList.push(message.patch.mask.buffer);
                }
            } else if (message.type === 'apply-patch' && message.applyPatch) {
                const {pixels, output} = message.applyPatch;
                for (const view of [pixels, output]) {
                    if (isTransferableFullBuffer(view)) {
                        transferList.push(view.buffer);
                    }
                }
            }
            const needsMirror = message.type === 'prepare-ocr' || message.type === 'recognize'
                || message.type === 'prepare-inpaint' || message.type === 'inpaint';
            const {transferInputs: _transferInputs, ...wireMessage} = message;
            const payload: MangaInferenceMessage = {
                ...wireMessage,
                ...(needsMirror && !message.mirrorState ? {mirrorState: snapshotMirrorState()} : {}),
                requestId,
                cpu,
            };
            try {
                if (transferList.length > 0) current.postMessage(payload, transferList);
                else current.postMessage(payload);
            }
            catch (error) { finish(error instanceof Error ? error : new Error(String(error)), true); }
        });
    }
    function request<T>(message: MangaInferenceRequest, signal?: AbortSignal, progress?: MangaInferenceProgress,inputFactory?:()=>ImageTextSegmentationSource,materialize?:()=>Promise<MangaInferenceRequest>): Promise<T> {
        const owner = generation;
        const result = schedule(laneOf(message.type), () => withLocalInferenceBudget(async () => {
            if(owner !== generation) throw new DOMException('漫画处理已取消','AbortError');
            if (workerPreference !== preference) {
                // 只在上一请求结束后切换；已有代理端口由新 Worker 按需重建真实会话。
                const preserved = Array.from(ports);
                terminate();
                for (const kind of preserved) ports.add(kind);
                cpu = preference === 'cpu'; workerPreference = preference;
            }
            // 工厂异常保持原对象，且不进入设备重试；排队取消/代次失效不读取原图。
            const input=()=>{
                if(!inputFactory)return message;
                if(signal?.aborted)throw new DOMException('漫画处理已取消','AbortError');
                const source=inputFactory();
                if(!isImageTextSegmentationSource(source))throw new MangaSegmentationProtocolError('图片分割输入无效');
                return {...message,source};
            };
            // 独占输入每次（含 CPU 重试）由调用方新建并转移；未送达或失败时由此处关闭位图，转移后关闭为空操作。
            const owned=async()=>{
                if(signal?.aborted)throw new DOMException('漫画处理已取消','AbortError');
                const next=await materialize!();
                if(owner!==generation||signal?.aborted){next.bitmap?.close();throw new DOMException('漫画处理已取消','AbortError');}
                return next;
            };
            const send=async(next:MangaInferenceRequest)=>{try{return await attempt<T>(next,signal,progress,Boolean(materialize));}finally{if(materialize)next.bitmap?.close();}};
            const initial=materialize?await owned():input();
            const preserved = Array.from(ports);
            try { return await send(initial); }
            catch (error) {
                if (owner !== generation || cpu || signal?.aborted || message.type.startsWith('dispose')||error instanceof MangaSegmentationProtocolError||error instanceof MangaModelAssetError||isOnnxJspiUnsupportedError(error)) throw error;
                cpu = true; progress?.('initializing');
                const next = materialize?await owned():input();
                if (!materialize && (
                    (next.type === 'inpaint' && (
                        (next.patch?.image instanceof Float32Array && next.patch.image.byteLength === 0)
                        || (next.patch?.mask instanceof Float32Array && next.patch.mask.byteLength === 0)
                    ))
                    || (next.type === 'segment' && next.source?.pixels instanceof Uint8ClampedArray && next.source.pixels.byteLength === 0)
                    || (next.type === 'apply-patch' && next.applyPatch !== undefined && (next.applyPatch.pixels.byteLength === 0 || next.applyPatch.output.byteLength === 0))
                )) {
                    throw error;
                }
                if (!signal?.aborted) for (const kind of preserved) ports.add(kind);
                return await send(next);
            }
        }, signal), signal);
        if(!signal) return result;
        return new Promise<T>((resolve,reject)=>{
            const abort=()=>reject(new DOMException('漫画处理已取消','AbortError'));
            signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
            void result.then(resolve,reject).finally(()=>signal.removeEventListener('abort',abort));
        });
    }
    return {
        setBackend(value: 'auto' | 'cpu') { preference = value; },
        syncMirrorState(state: MangaMirrorSyncState = snapshotMirrorState()) {
            if (!worker) return;
            try {
                worker.postMessage({type: 'sync-mirror', requestId: ++sequence, cpu, mirrorState: state});
            } catch { /* Worker 已关闭时，后续新建会携带最新镜像状态。 */ }
        },
        getDiagnostics(): MangaInferenceDiagnostics {
            return {preference, cpuFallback: preference === 'auto' && cpu, stage, executionProviders: [...executionProviders]};
        },
        getDownloadState(): MangaDownloadState | undefined {
            return downloadState ? {...downloadState} : undefined;
        },
        async prepare(kind: 'ocr' | 'inpaint', signal?: AbortSignal, progress?: MangaInferenceProgress, sourceLanguage?: string) {
            const owner = generation;
            await request({type: `prepare-${kind}`, ...(kind === 'ocr' && sourceLanguage ? {sourceLanguage} : {})}, signal, progress);
            if (owner !== generation || signal?.aborted) throw new DOMException('漫画处理已取消', 'AbortError');
            ports.add(kind); orphanWarm = false; clearWarmIdle();
        },
        request,
        async prepareTextSegmentation(signal?:AbortSignal,progress?:MangaInferenceProgress):Promise<boolean>{
            clearSegIdle();const owner=generation;
            try{
                const ready=await admitted(owner,()=>request<boolean>({type:'prepare-seg'},signal,progress));
                if(owner!==generation||signal?.aborted)throw new DOMException('漫画处理已取消','AbortError');
                if(ready){ports.add('seg');orphanWarm=false;clearWarmIdle();}
                return ready;
            }finally{if(owner===generation)keepSegWarm();}
        },
        async segmentText(inputFactory:()=>ImageTextSegmentationSource,signal?:AbortSignal,progress?:MangaInferenceProgress,options?:{transferPixels?:boolean}):Promise<Uint8Array>{
            clearSegIdle();
            if(!ports.has('seg'))throw new MangaSegmentationProtocolError('图片分割尚未准备');
            const owner=generation;
            const requestMessage: MangaInferenceRequest = options?.transferPixels ? {type:'segment', transferInputs: true} : {type:'segment'};
            try{return await admitted(owner,()=>request<Uint8Array>(requestMessage,signal,progress,inputFactory));}
            finally{if(owner===generation)keepSegWarm();}
        },
        async release(kind: 'ocr' | 'inpaint' | 'seg') {
            if (kind === 'seg') clearSegIdle();
            ports.delete(kind);
            if (!worker) {
                cpu = false;
                return;
            }
            const disposeType = `dispose-${kind}` as const;
            await schedule(laneOf(disposeType), () => withLocalInferenceBudget(async () => {
                ports.delete(kind);
                if (worker) await attempt<void>({type: disposeType});
                ports.delete(kind);
                if (!ports.size && !active && ocrQueue.length === 0 && inpaintQueue.length === 0) {
                    terminate();
                    cpu = false;
                }
            }));
        },
        dispose() { generation++; terminate(new DOMException('漫画处理已取消', 'AbortError')); downloadState = undefined; cpu = false; stage = 'idle'; },
    };
}

export const mangaInferenceClient = /* @__PURE__ */ createMangaInferenceClient(
    () => new Worker(mangaExtensionUrl('mangaInferenceWorker.js'), {type: 'module'}),
    {engineId: 'manga-inference', residency: sharedLocalModelResidency},
);
