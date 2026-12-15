/**
 * @file tests/edgeHardwareProbe.test.ts
 * 文件职责：验证 WASM SIMD 探测与端侧 AI 统一硬件能力探测的全部能力位、推荐线程策略和会话缓存行为。
 * 主要内容：覆盖 supportsWasmSimd 正常/异常路径与 probeEdgeHardwareCapabilities 的 WebGPU/FP16/SIMD/JSPI/Memory64/SharedArrayBuffer/内存/线程/内置翻译及缓存刷新分支。
 * 模块边界：仅注入模拟 host 与全局替身，不依赖宿主机真实 GPU 或浏览器环境。
 */

import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
    probeEdgeHardwareCapabilities,
    resetEdgeHardwareCapabilitiesCache,
    type EdgeHardwareProbeHost,
} from '@/src/platform/browser/edgeHardwareProbe';
import {supportsWasmSimd} from '@/src/shared/onnx/wasmBinary';

beforeEach(() => {
    resetEdgeHardwareCapabilitiesCache();
});

afterEach(() => {
    vi.unstubAllGlobals();
    resetEdgeHardwareCapabilitiesCache();
});

describe('edge hardware capability probe', () => {
    it('detects WebAssembly SIMD cleanly and handles missing or throwing WebAssembly globals', () => {
        expect(supportsWasmSimd()).toBe(true);

        vi.stubGlobal('WebAssembly', {
            validate: vi.fn(() => {
                throw new Error('validate failed');
            }),
        });
        expect(supportsWasmSimd()).toBe(false);

        vi.stubGlobal('WebAssembly', undefined);
        expect(supportsWasmSimd()).toBe(false);
    });

    it('probes full hardware capability set on a high-end WebGPU + FP16 + SAB + Memory64 host', async () => {
        const host: EdgeHardwareProbeHost = {
            navigator: {
                gpu: {
                    requestAdapter: async () => ({features: new Set(['shader-f16'])}),
                },
                hardwareConcurrency: 12,
                deviceMemory: 16,
            },
            SharedArrayBuffer: function FakeSab() {},
            crossOriginIsolated: true,
            WebAssembly: {validate: () => true},
            Translator: {create: () => undefined},
        };

        const result = await probeEdgeHardwareCapabilities({
            host,
            now: () => 42_000,
            detectWasmSimd: () => true,
            detectWasmJspi: () => true,
        });

        expect(result).toEqual({
            webgpu: true,
            webgpuF16: true,
            wasmSimd: true,
            wasmJspi: true,
            wasmMemory64: true,
            sharedArrayBuffer: true,
            hardwareConcurrency: 12,
            deviceMemoryGb: 16,
            recommendedThreads: 4,
            browserTranslationApi: true,
            probedAt: 42_000,
        });
    });

    it('caps threads for low-memory or non-SAB hosts and handles missing/failing GPU and Memory64', async () => {
        const lowMemHost: EdgeHardwareProbeHost = {
            navigator: {
                gpu: {
                    requestAdapter: async () => ({features: new Set()}),
                },
                hardwareConcurrency: 8,
                deviceMemory: 4,
            },
            SharedArrayBuffer: function FakeSab() {},
            crossOriginIsolated: true,
            WebAssembly: {
                validate: () => {
                    throw new Error('memory64 unsupported');
                },
            },
        };
        const lowMem = await probeEdgeHardwareCapabilities({
            host: lowMemHost,
            now: () => 100,
            detectWasmSimd: () => true,
            detectWasmJspi: () => false,
        });
        expect(lowMem.webgpu).toBe(true);
        expect(lowMem.webgpuF16).toBe(false);
        expect(lowMem.wasmMemory64).toBe(false);
        expect(lowMem.recommendedThreads).toBe(2);

        const noSabHost: EdgeHardwareProbeHost = {
            navigator: {
                gpu: {
                    requestAdapter: async () => null,
                },
                hardwareConcurrency: 0,
                deviceMemory: -1,
            },
            SharedArrayBuffer: function FakeSab() {},
            crossOriginIsolated: false,
            WebAssembly: {validate: () => false},
        };
        const noSab = await probeEdgeHardwareCapabilities({
            host: noSabHost,
            now: () => 200,
            detectWasmSimd: () => false,
            detectWasmJspi: () => false,
        });
        expect(noSab.webgpu).toBe(false);
        expect(noSab.sharedArrayBuffer).toBe(false);
        expect(noSab.hardwareConcurrency).toBe(4);
        expect(noSab.deviceMemoryGb).toBeNull();
        expect(noSab.recommendedThreads).toBe(1);

        const throwingGpuHost: EdgeHardwareProbeHost = {
            navigator: {
                gpu: {
                    requestAdapter: async () => {
                        throw new Error('adapter crashed');
                    },
                },
            },
        };
        const gpuFailed = await probeEdgeHardwareCapabilities({
            host: throwingGpuHost,
            now: () => 300,
            detectWasmSimd: () => false,
            detectWasmJspi: () => false,
        });
        expect(gpuFailed.webgpu).toBe(false);
        expect(gpuFailed.webgpuF16).toBe(false);

        const noGpuHost: EdgeHardwareProbeHost = {navigator: {}};
        const noGpu = await probeEdgeHardwareCapabilities({
            host: noGpuHost,
            detectWasmSimd: () => false,
            detectWasmJspi: () => false,
        });
        expect(noGpu.webgpu).toBe(false);
        expect(noGpu.probedAt).toBeGreaterThan(0);

        const bareHost = await probeEdgeHardwareCapabilities({
            host: {},
            detectWasmSimd: () => false,
            detectWasmJspi: () => false,
        });
        expect(bareHost.webgpu).toBe(false);
        expect(bareHost.sharedArrayBuffer).toBe(false);
    });

    it('caches default host probe, deduplicates concurrent calls, and supports forceRefresh', async () => {
        let resolveAdapter!: (value: {features: ReadonlySet<string>} | null) => void;
        const requestAdapter = vi.fn(() => new Promise<{features: ReadonlySet<string>} | null>((resolve) => {
            resolveAdapter = resolve;
        }));
        vi.stubGlobal('navigator', {
            gpu: {requestAdapter},
            hardwareConcurrency: 6,
            deviceMemory: 8,
        });

        let timestamp = 1_000;
        const p1 = probeEdgeHardwareCapabilities({now: () => ++timestamp});
        const p2 = probeEdgeHardwareCapabilities({now: () => ++timestamp});
        expect(requestAdapter).toHaveBeenCalledTimes(1);

        resolveAdapter({features: new Set(['shader-f16'])});
        const [r1, r2] = await Promise.all([p1, p2]);
        expect(r1).toBe(r2);

        const r3 = await probeEdgeHardwareCapabilities({now: () => ++timestamp});
        expect(r3).toBe(r1);
        expect(requestAdapter).toHaveBeenCalledTimes(1);

        requestAdapter.mockResolvedValueOnce(null);
        const refreshed = await probeEdgeHardwareCapabilities({forceRefresh: true, now: () => ++timestamp});
        expect(refreshed).not.toBe(r1);
        expect(refreshed.webgpu).toBe(false);
        expect(requestAdapter).toHaveBeenCalledTimes(2);

        // Resetting cache while a probe is in-flight prevents stale finally from clearing newer state
        let resolveResettable!: (value: {features: ReadonlySet<string>} | null) => void;
        requestAdapter.mockImplementationOnce(() => new Promise(resolve => { resolveResettable = resolve; }));
        const stalePending = probeEdgeHardwareCapabilities({forceRefresh: true});
        resetEdgeHardwareCapabilitiesCache();
        resolveResettable(null);
        await stalePending;
    });

    it('filters software/low-limit WebGPU adapters, bounds stalled probes with timeout, and requires crossOriginIsolated === true', async () => {
        vi.useFakeTimers();
        try {
            // crossOriginIsolated === undefined must NOT report sharedArrayBuffer as true
            const undefinedIsolation = await probeEdgeHardwareCapabilities({
                host: {
                    navigator: {hardwareConcurrency: 8, deviceMemory: 16},
                    SharedArrayBuffer: function FakeSab() {},
                },
                detectWasmSimd: () => true,
                detectWasmJspi: () => false,
            });
            expect(undefinedIsolation.sharedArrayBuffer).toBe(false);
            expect(undefinedIsolation.recommendedThreads).toBe(1);

            // Software / fallback / insufficient-limit adapters must report webgpu=false & webgpuF16=false
            for (const badAdapter of [
                {isFallbackAdapter: true, features: new Set(['shader-f16'])},
                {info: {description: 'Google SwiftShader'}, features: new Set(['shader-f16'])},
                {limits: {maxStorageBufferBindingSize: 64 * 1024 * 1024}, features: new Set(['shader-f16'])},
                {limits: {maxBufferSize: 128 * 1024 * 1024}, features: new Set(['shader-f16'])},
                {limits: {maxComputeWorkgroupStorageSize: 8_192}, features: new Set(['shader-f16'])},
            ]) {
                const res = await probeEdgeHardwareCapabilities({
                    host: {navigator: {gpu: {requestAdapter: async () => badAdapter}}},
                    detectWasmSimd: () => false,
                    detectWasmJspi: () => false,
                });
                expect(res.webgpu).toBe(false);
                expect(res.webgpuF16).toBe(false);
            }

            // Stalled GPU driver must time out cleanly in 2s without hanging inflightProbe
            const stalled = probeEdgeHardwareCapabilities({
                host: {navigator: {gpu: {requestAdapter: () => new Promise(() => undefined)}}},
                detectWasmSimd: () => false,
                detectWasmJspi: () => false,
            });
            await vi.advanceTimersByTimeAsync(2_000);
            const stalledResult = await stalled;
            expect(stalledResult.webgpu).toBe(false);
            expect(stalledResult.webgpuF16).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});
