/**
 * @file src/platform/browser/edgeHardwareProbe.ts
 * 文件职责：在浏览器扩展或离屏页面中统一探测端侧 AI 推理相关的硬件与运行时能力。
 * 主要内容：聚合 WebGPU 及 shader-f16、WASM SIMD、WASM JSPI、WASM Memory64、SharedArrayBuffer、逻辑核心数、设备内存、推荐推理线程数以及浏览器内置 Translator API，并提供带会话缓存和强制刷新选项的 probeEdgeHardwareCapabilities。
 * 模块边界：本文件属于 platform 浏览器探测层，只读只测不修改全局配置、不初始化模型 Worker、不下载模型，也不直接渲染 UI。
 */

import type {EdgeHardwareCapabilities} from '@/src/core/edge-ai/types';
import {supportsOnnxJspi, supportsWasmSimd} from '@/src/shared/onnx/wasmBinary';
import {hasBrowserTranslationApi} from './capabilities';

// 最小合法 WebAssembly Memory64 模块字节（flags=0x04 声明 64 位线性内存）。
const WASM_MEMORY64_PROBE_BYTES = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x05, 0x03, 0x01, 0x04, 0x00,
]);

export interface EdgeHardwareProbeHost {
    readonly navigator?: {
        readonly gpu?: {
            requestAdapter?: () => Promise<{readonly features?: ReadonlySet<string>} | null>;
        };
        readonly hardwareConcurrency?: unknown;
        readonly deviceMemory?: unknown;
    };
    readonly SharedArrayBuffer?: unknown;
    readonly crossOriginIsolated?: unknown;
    readonly WebAssembly?: {
        validate?: (bytes: BufferSource) => boolean;
    };
    readonly Translator?: {readonly create?: unknown};
    readonly translation?: {readonly createTranslator?: unknown};
}

export interface EdgeHardwareProbeOptions {
    readonly forceRefresh?: boolean;
    readonly host?: EdgeHardwareProbeHost;
    readonly now?: () => number;
    readonly detectWasmSimd?: () => boolean;
    readonly detectWasmJspi?: () => boolean;
}

let cachedCapabilities: EdgeHardwareCapabilities | null = null;
let inflightProbe: Promise<EdgeHardwareCapabilities> | null = null;

function supportsWasmMemory64(host: EdgeHardwareProbeHost): boolean {
    try {
        const wasm = host.WebAssembly;
        return typeof wasm?.validate === 'function' && wasm.validate(WASM_MEMORY64_PROBE_BYTES);
    } catch {
        return false;
    }
}

function readHardwareConcurrency(host: EdgeHardwareProbeHost): number {
    const raw = host.navigator?.hardwareConcurrency;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
        return Math.floor(raw);
    }
    return 4;
}

function readDeviceMemoryGb(host: EdgeHardwareProbeHost): number | null {
    const raw = host.navigator?.deviceMemory;
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : null;
}

function computeRecommendedThreads(
    hardwareConcurrency: number,
    sharedArrayBuffer: boolean,
    deviceMemoryGb: number | null,
): number {
    if (!sharedArrayBuffer) return 1;
    const cpuHalf = Math.max(1, Math.min(4, Math.floor(hardwareConcurrency / 2)));
    if (deviceMemoryGb !== null && deviceMemoryGb <= 4) {
        return Math.min(2, cpuHalf);
    }
    return cpuHalf;
}

async function probeWebGpu(host: EdgeHardwareProbeHost): Promise<{webgpu: boolean; webgpuF16: boolean}> {
    const requestAdapter = host.navigator?.gpu?.requestAdapter;
    if (typeof requestAdapter !== 'function') {
        return {webgpu: false, webgpuF16: false};
    }
    try {
        const adapter = await requestAdapter.call(host.navigator!.gpu);
        if (!adapter) return {webgpu: false, webgpuF16: false};
        const webgpuF16 = typeof adapter.features?.has === 'function' && adapter.features.has('shader-f16');
        return {webgpu: true, webgpuF16};
    } catch {
        return {webgpu: false, webgpuF16: false};
    }
}

async function runHardwareProbe(
    host: EdgeHardwareProbeHost,
    now: () => number,
    detectWasmSimd: () => boolean,
    detectWasmJspi: () => boolean,
): Promise<EdgeHardwareCapabilities> {
    const {webgpu, webgpuF16} = await probeWebGpu(host);
    const wasmSimd = detectWasmSimd();
    const wasmJspi = detectWasmJspi();
    const wasmMemory64 = supportsWasmMemory64(host);
    const sharedArrayBuffer = typeof host.SharedArrayBuffer === 'function' && host.crossOriginIsolated !== false;
    const hardwareConcurrency = readHardwareConcurrency(host);
    const deviceMemoryGb = readDeviceMemoryGb(host);
    const recommendedThreads = computeRecommendedThreads(hardwareConcurrency, sharedArrayBuffer, deviceMemoryGb);
    const browserTranslationApi = hasBrowserTranslationApi(host);

    return Object.freeze({
        webgpu,
        webgpuF16,
        wasmSimd,
        wasmJspi,
        wasmMemory64,
        sharedArrayBuffer,
        hardwareConcurrency,
        deviceMemoryGb,
        recommendedThreads,
        browserTranslationApi,
        probedAt: now(),
    });
}

/** 统一探测端侧 AI 硬件与浏览器运行时能力；默认在当前会话复用结果，支持强制刷新。 */
export async function probeEdgeHardwareCapabilities(
    options: EdgeHardwareProbeOptions = {},
): Promise<EdgeHardwareCapabilities> {
    const now = options.now ?? Date.now;
    const detectWasmSimd = options.detectWasmSimd ?? supportsWasmSimd;
    const detectWasmJspi = options.detectWasmJspi ?? supportsOnnxJspi;

    if (options.host) {
        return runHardwareProbe(options.host, now, detectWasmSimd, detectWasmJspi);
    }
    if (!options.forceRefresh && cachedCapabilities) {
        return cachedCapabilities;
    }
    if (!options.forceRefresh && inflightProbe) {
        return inflightProbe;
    }
    const pending = runHardwareProbe(globalThis as unknown as EdgeHardwareProbeHost, now, detectWasmSimd, detectWasmJspi)
        .then((result) => {
            cachedCapabilities = result;
            return result;
        })
        .finally(() => {
            if (inflightProbe === pending) inflightProbe = null;
        });
    inflightProbe = pending;
    return pending;
}

/** 仅供测试重置模块级硬件探测缓存。 */
export function resetEdgeHardwareCapabilitiesCache(): void {
    cachedCapabilities = null;
    inflightProbe = null;
}
