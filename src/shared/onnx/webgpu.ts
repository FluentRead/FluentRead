/**
 * @file src/shared/onnx/webgpu.ts
 * 文件职责：为本地音频、漫画与端侧 AI 能力探测统一检测可用的硬件 WebGPU，避免软件适配器、低能力显存限制与卡住的探测阻塞 CPU 回退或误报支持。
 * 主要内容：提供有界请求高性能适配器、过滤软件渲染器与低于安全显存/工作组上限适配器的 probeWebGpuAdapter（含 shader-f16 探测），以及向调用方返回诊断摘要的 probeWebGpu。
 * 模块边界：不创建 GPU device 或模型，不读取配置；失败后的设备选择、缓存和会话释放由各运行时管理。
 */

export interface WebGpuProbeResult {
    available: boolean;
    info: string;
}

export interface WebGpuDetailedProbeResult extends WebGpuProbeResult {
    f16: boolean;
}

export interface WebGpuAdapterInfo {
    readonly isFallbackAdapter?: boolean;
    readonly vendor?: string;
    readonly architecture?: string;
    readonly device?: string;
    readonly description?: string;
}

export interface WebGpuAdapterLimits {
    readonly maxStorageBufferBindingSize?: number;
    readonly maxBufferSize?: number;
    readonly maxComputeWorkgroupStorageSize?: number;
}

export interface WebGpuProbeAdapter {
    readonly isFallbackAdapter?: boolean;
    readonly info?: WebGpuAdapterInfo;
    readonly limits?: WebGpuAdapterLimits;
    readonly features?: {readonly has?: (feature: string) => boolean};
}

export interface WebGpuProbeNavigator {
    readonly gpu?: {
        readonly requestAdapter?: (options?: {powerPreference: 'high-performance'}) => Promise<WebGpuProbeAdapter | null>;
    };
}

const MIN_STORAGE_BUFFER_BINDING_SIZE = 128 * 1024 * 1024;
const MIN_BUFFER_SIZE = 256 * 1024 * 1024;
const MIN_COMPUTE_WORKGROUP_STORAGE_SIZE = 16_384;
const DEFAULT_WEBGPU_PROBE_TIMEOUT_MS = 2_000;

function hasInsufficientAdapterLimits(limits: WebGpuAdapterLimits | undefined): boolean {
    if (!limits) return false;
    return (typeof limits.maxStorageBufferBindingSize === 'number'
        && limits.maxStorageBufferBindingSize < MIN_STORAGE_BUFFER_BINDING_SIZE)
        || (typeof limits.maxBufferSize === 'number'
            && limits.maxBufferSize < MIN_BUFFER_SIZE)
        || (typeof limits.maxComputeWorkgroupStorageSize === 'number'
            && limits.maxComputeWorkgroupStorageSize < MIN_COMPUTE_WORKGROUP_STORAGE_SIZE);
}

/**
 * 统一硬件 WebGPU 探测：有界 2 秒超时、过滤软件/回退适配器与显存/工作组上限不足的适配器，并检测 shader-f16。
 */
export async function probeWebGpuAdapter(
    navigatorOverride?: WebGpuProbeNavigator,
    timeoutMs = DEFAULT_WEBGPU_PROBE_TIMEOUT_MS,
): Promise<WebGpuDetailedProbeResult> {
    const unavailable: WebGpuDetailedProbeResult = {available: false, f16: false, info: ''};
    let result = unavailable;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const runtimeNavigator = navigatorOverride ?? (globalThis.navigator as WebGpuProbeNavigator | undefined);
        const requestAdapter = runtimeNavigator?.gpu?.requestAdapter;
        if (typeof requestAdapter !== 'function') return unavailable;
        const adapter = await Promise.race([
            requestAdapter.call(runtimeNavigator!.gpu, {powerPreference: 'high-performance'}),
            new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); }),
        ]);
        if (adapter) {
            const adapterInfo = adapter.info;
            const info = [adapterInfo?.vendor, adapterInfo?.architecture, adapterInfo?.device, adapterInfo?.description]
                .filter(Boolean).join(' / ');
            const software = adapter.isFallbackAdapter === true || adapterInfo?.isFallbackAdapter === true
                || /swiftshader|software|llvmpipe|fallback/i.test(info);
            const unusable = software || hasInsufficientAdapterLimits(adapter.limits);
            const f16 = !unusable && typeof adapter.features?.has === 'function' && adapter.features.has('shader-f16');
            result = {available: !unusable, f16, info: unusable ? '' : info};
        }
    } catch {
        // 能力或驱动异常均视为不可用，由调用方继续 CPU 路径。
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
    return result;
}

const GLOBAL_WEBGPU_FAILURE_KEY = '*';
let cachedAdapterProbe: Promise<WebGpuDetailedProbeResult> | undefined;
const failedWebGpuBackends = new Map<string, string>();

function normalizeAdapterFailureKey(adapterInfo?: string): string {
    const trimmed = adapterInfo?.trim().toLowerCase();
    return trimmed ? trimmed : GLOBAL_WEBGPU_FAILURE_KEY;
}

/** 记录跨引擎共享的 WebGPU 驱动/后端故障，避免多个 Worker 对同一损坏驱动重复挂起重试。 */
export function markWebGpuBackendFailed(reason: string, adapterInfo?: string): void {
    failedWebGpuBackends.set(normalizeAdapterFailureKey(adapterInfo), reason || 'unknown');
}

/** 检查指定适配器（或全局默认 WebGPU 后端）是否已记录过故障。 */
export function isWebGpuBackendFailed(adapterInfo?: string): boolean {
    if (failedWebGpuBackends.has(GLOBAL_WEBGPU_FAILURE_KEY)) return true;
    const key = adapterInfo?.trim().toLowerCase();
    return key ? failedWebGpuBackends.has(key) : false;
}

/** 重置进程内 WebGPU 探测缓存与故障账本（供测试与环境切换使用）。 */
export function resetWebGpuProbeCache(): void {
    cachedAdapterProbe = undefined;
    failedWebGpuBackends.clear();
}

/**
 * 进程级缓存的硬件 WebGPU 探测：传入 navigatorOverride 时直接探测而不污染缓存；
 * 若故障账本已命中则立即返回不可用，避免跨引擎重复触发 15-60s 驱动挂起。
 */
export function getCachedWebGpuAdapterProbe(
    navigatorOverride?: WebGpuProbeNavigator,
    timeoutMs = DEFAULT_WEBGPU_PROBE_TIMEOUT_MS,
): Promise<WebGpuDetailedProbeResult> {
    if (navigatorOverride !== undefined) {
        return probeWebGpuAdapter(navigatorOverride, timeoutMs);
    }
    if (isWebGpuBackendFailed()) {
        return Promise.resolve({available: false, f16: false, info: ''});
    }
    if (!cachedAdapterProbe) {
        cachedAdapterProbe = probeWebGpuAdapter(undefined, timeoutMs);
    }
    return cachedAdapterProbe.then((result) => (
        result.available && isWebGpuBackendFailed(result.info)
            ? {available: false, f16: false, info: ''}
            : result
    ));
}

/** 探测不分配显存；驱动无响应超过两秒或硬件上限不足时，本次处理直接使用 CPU。 */
export async function probeWebGpu(): Promise<WebGpuProbeResult> {
    const {available, info} = await probeWebGpuAdapter();
    return {available, info};
}
