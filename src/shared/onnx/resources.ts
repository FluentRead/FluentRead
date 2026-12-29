/**
 * @file src/shared/onnx/resources.ts
 * 文件职责：为本地推理复用有界并行、内存与核数感知的 WASM 线程选择和有上限的计算间歇预算，保留浏览器与用户任务的资源。
 * 主要内容：低核或低内存设备单任务且低内存锁定单线程，高核高内存设备适度放宽 WASM 线程上限；推理与初始化按 70% 计算时间预算让出线程并默认封顶单次间歇为 1.5 秒，同时支持 WebGPU 等路径跳过人工休眠，排队取消不打断其他任务。
 * 模块边界：不加载模型、不配置跨源隔离、不创建 Worker；预算按运行上下文持有，Offscreen 共享并行闸门，Worker 持有自己的计算间歇。不能保证不可中断的原生算子瞬时 CPU 低于 80%。
 */
const DEFAULT_MAX_PACER_REST_MS = 1_500;
const MULTICORE_COOPERATIVE_YIELD_MS = 16;
const LOW_CORE_COOPERATIVE_YIELD_MS = 48;

export interface InferencePacerOptions {
    /** 跳过本次执行前后的计算间歇，适用于 WebGPU 硬件加速等非 CPU 占满路径。 */
    skipRest?: boolean;
    /** 覆盖单次计算后的最大间歇上限（毫秒）。 */
    maxRestMs?: number;
}

export function localInferenceLimits(cores: number = globalThis.navigator?.hardwareConcurrency ?? 1, memory: number = (globalThis.navigator as {deviceMemory?: number})?.deviceMemory ?? 8) {
    const hardware = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 1;
    const sufficientMemory = memory > 4;
    const threads = !sufficientMemory || hardware < 4
        ? 1
        : hardware >= 12
            ? Math.min(4, Math.floor(hardware / 4))
            : 2;
    return {jobs: hardware >= 8 && sufficientMemory ? 2 : 1, threads};
}

let singleThread = false;
/** 失败后的全新 Worker 将线程数锁定为一，避免重复尝试不可用的 pthread。 */
export function forceSingleThreadInference(): void { singleThread = true; }
export function localWasmThreads(): number {
    return !singleThread && globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined'
        ? localInferenceLimits().threads : 1;
}

/** 高吞吐推理（如 WASM LLM）在 8GB+ 多核且具备 COI+SAB 时使用更高线程上限（最多 6 线程）。 */
export function localHighThroughputWasmThreads(
    cores: number = globalThis.navigator?.hardwareConcurrency ?? 1,
    memory: number = (globalThis.navigator as {deviceMemory?: number})?.deviceMemory ?? 8,
): number {
    if (singleThread || globalThis.crossOriginIsolated !== true || typeof SharedArrayBuffer === 'undefined') {
        return 1;
    }
    const hardware = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 1;
    if (memory < 8 || hardware < 4) return localInferenceLimits(hardware, memory).threads;
    // 10–11 核设备（如 Apple M4 4P+6E）使用 5 线程会溢出到 E-core 产生约 22–30% 性能回退，收敛为 4 线程。
    const raw = Math.min(6, Math.max(2, Math.floor(hardware * 0.5)));
    return raw === 5 ? 4 : raw;
}

/** WebGPU 跳过人工休眠；6 核及以上 CPU 使用轻量 16ms 协作让出上限，低核设备使用有界 48ms 协作让出上限。 */
export function localCooperativePacerOptions(
    isWebGpu: boolean,
    cores: number = globalThis.navigator?.hardwareConcurrency ?? 1,
): InferencePacerOptions {
    if (isWebGpu) return {skipRest: true};
    const hardware = Number.isFinite(cores) && cores >= 1 ? Math.floor(cores) : 1;
    return {maxRestMs: hardware >= 6 ? MULTICORE_COOPERATIVE_YIELD_MS : LOW_CORE_COOPERATIVE_YIELD_MS};
}

export function createLocalInferenceBudget(limit: number) {
    let active = 0;
    let consecutiveInteractive = 0;
    type Waiter = {start(): void; cancel(): void};
    const waiting: Waiter[] = [];
    const interactive: Waiter[] = [];
    return async function run<T>(operation: () => Promise<T>, signal?: AbortSignal, priority?: 'interactive' | 'batch'): Promise<T> {
        if (signal?.aborted) throw new DOMException('本地推理已取消', 'AbortError');
        if (active < limit) active++;
        else await new Promise<void>((resolve, reject) => {
            const queue = priority === 'interactive' ? interactive : waiting;
            const entry = {
                start() { signal?.removeEventListener('abort', entry.cancel); active++; resolve(); },
                cancel() { queue.splice(queue.indexOf(entry), 1); reject(new DOMException('本地推理已取消', 'AbortError')); },
            };
            queue.push(entry); signal?.addEventListener('abort', entry.cancel, {once: true});
        });
        try {
            if (signal?.aborted) throw new DOMException('本地推理已取消', 'AbortError');
            return await operation();
        } finally {
            active--;
            // 不打断正在生成的句子。两队都在等待时，连续三次交互后给正文一个槽。
            const preferInteractive = interactive.length > 0 && (!waiting.length || consecutiveInteractive < 3);
            consecutiveInteractive = preferInteractive && waiting.length ? consecutiveInteractive + 1 : 0;
            (preferInteractive ? interactive : waiting).shift()?.start();
        }
    };
}

export function createInferencePacer(
    now = () => performance.now(),
    sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
    defaultMaxRestMs = DEFAULT_MAX_PACER_REST_MS,
) {
    let readyAt = 0;
    let tail: Promise<void> = Promise.resolve();
    return function run<T>(operation: () => Promise<T>, options?: InferencePacerOptions): Promise<T> {
        const result = tail.then(async () => {
            const skipRest = options?.skipRest === true;
            if (!skipRest) {
                const rest = readyAt - now();
                if (rest > 0) await sleep(rest);
            }
            const started = now();
            try { return await operation(); }
            finally {
                if (!skipRest) {
                    const finished = now();
                    const cap = options?.maxRestMs ?? defaultMaxRestMs;
                    readyAt = finished + Math.min((finished - started) * 3 / 7, Math.max(0, cap));
                }
            }
        });
        tail = result.then(() => undefined, () => undefined);
        return result;
    };
}

export const withLocalInferenceBudget = createLocalInferenceBudget(localInferenceLimits().jobs);
export const paceLocalInference = createInferencePacer();
// 推理失败时可能在尚未返回的 run() 中重建会话；独立初始化队列避免与推理队列互等。
export const paceLocalInitialization = createInferencePacer();

const sharedWasmModules = new Map<string, Promise<WebAssembly.Module>>();

/**
 * 预编译并按 URL 缓存共享 WebAssembly.Module，供多个推理 Worker 通过结构化克隆零重编译复用。
 * 优先走流式编译 compileStreaming，失败或自定义字节源时透明回退 WebAssembly.compile，失败结果不驻留缓存。
 */
export function compileSharedWasmModule(
    url: string,
    loadBytes?: () => Promise<BufferSource>,
): Promise<WebAssembly.Module> {
    const existing = sharedWasmModules.get(url);
    if (existing) return existing;
    const pending = (async () => {
        if (!loadBytes && typeof WebAssembly.compileStreaming === 'function' && typeof fetch === 'function') {
            try {
                return await WebAssembly.compileStreaming(fetch(url));
            } catch {
                // 非 application/wasm MIME 或离线拦截等场景回退缓冲编译。
            }
        }
        const bytes = loadBytes
            ? await loadBytes()
            : await (await fetch(url)).arrayBuffer();
        return await WebAssembly.compile(bytes);
    })().catch((error) => {
        sharedWasmModules.delete(url);
        throw error;
    });
    sharedWasmModules.set(url, pending);
    return pending;
}

export function clearSharedWasmModuleCache(): void {
    sharedWasmModules.clear();
}
