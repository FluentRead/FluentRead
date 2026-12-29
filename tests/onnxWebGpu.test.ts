import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    getCachedWebGpuAdapterProbe,
    isWebGpuBackendFailed,
    markWebGpuBackendFailed,
    probeWebGpu,
    probeWebGpuAdapter,
    resetWebGpuProbeCache,
} from '@/src/shared/onnx/webgpu';

afterEach(() => { resetWebGpuProbeCache(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('local audio hardware WebGPU probe', () => {
    it('uses a high-performance hardware adapter without allocating a device', async () => {
        const requestAdapter = vi.fn().mockResolvedValue({info: {vendor: 'apple', architecture: 'metal'}});
        vi.stubGlobal('navigator', {gpu: {requestAdapter}});
        await expect(probeWebGpu()).resolves.toEqual({available: true, info: 'apple / metal'});
        expect(requestAdapter).toHaveBeenCalledWith({powerPreference: 'high-performance'});
    });

    it.each([
        undefined,
        {},
        {gpu: {}},
        {gpu: {requestAdapter: async () => null}},
        {gpu: {requestAdapter: () => {throw new Error('synchronous driver failure');}}},
        {gpu: {requestAdapter: async () => {throw new Error('driver unavailable');}}},
        {gpu: {requestAdapter: async () => ({isFallbackAdapter: true})}},
        ...['SwiftShader', 'software', 'llvmpipe', 'fallback'].map(description => ({gpu: {requestAdapter: async () => ({info: {description}})}})),
    ])('falls back when hardware is unavailable (%#)', async (runtimeNavigator) => {
        vi.stubGlobal('navigator', runtimeNavigator);
        await expect(probeWebGpu()).resolves.toEqual({available: false, info: ''});
    });

    it.each(['HeadlessChrome', 'HeadlessEdge'])('rejects actual software adapters in %s', async userAgent => {
        for (const adapter of [
            {isFallbackAdapter: true},
            {info: {isFallbackAdapter: true}},
            {info: {description: 'SwiftShader'}},
        ]) {
            const requestAdapter = vi.fn().mockResolvedValue(adapter);
            vi.stubGlobal('navigator', {userAgent, gpu: {requestAdapter}});
            await expect(probeWebGpu()).resolves.toEqual({available: false, info: ''});
            expect(requestAdapter).toHaveBeenCalledOnce();
            expect(requestAdapter).toHaveBeenCalledWith({powerPreference: 'high-performance'});
        }
    });

    it.each(['HeadlessChrome', 'HeadlessEdge'])('accepts actual hardware adapters in %s without allocating a device', async userAgent => {
        const requestDevice = vi.fn();
        const requestAdapter = vi.fn().mockResolvedValue({
            isFallbackAdapter: false,
            info: {isFallbackAdapter: false, vendor: 'apple', architecture: 'metal'},
            requestDevice,
        });
        vi.stubGlobal('navigator', {userAgent, gpu: {requestAdapter}});
        await expect(probeWebGpu()).resolves.toEqual({available: true, info: 'apple / metal'});
        expect(requestAdapter).toHaveBeenCalledOnce();
        expect(requestAdapter).toHaveBeenCalledWith({powerPreference: 'high-performance'});
        expect(requestDevice).not.toHaveBeenCalled();
    });

    it('does not require optional adapter information', async () => {
        vi.stubGlobal('navigator', {gpu: {requestAdapter: async () => ({})}});
        await expect(probeWebGpu()).resolves.toEqual({available: true, info: ''});
    });

    it('bounds a stalled driver probe and ignores its late result', async () => {
        vi.useFakeTimers();
        let release!: (adapter: {}) => void;
        vi.stubGlobal('navigator', {gpu: {requestAdapter: () => new Promise(resolve => { release = resolve; })}});
        const probe = probeWebGpu();
        await vi.advanceTimersByTimeAsync(2_000);
        await expect(probe).resolves.toEqual({available: false, info: ''});
        release({});
        await expect(probe).resolves.toEqual({available: false, info: ''});
        expect(vi.getTimerCount()).toBe(0);
    });

    it('rejects adapters whose storage/buffer/workgroup limits fall below safe minimums', async () => {
        for (const limits of [
            {maxStorageBufferBindingSize: 64 * 1024 * 1024},
            {maxBufferSize: 128 * 1024 * 1024},
            {maxComputeWorkgroupStorageSize: 8_192},
        ]) {
            vi.stubGlobal('navigator', {gpu: {requestAdapter: async () => ({info: {vendor: 'gpu'}, limits})}});
            await expect(probeWebGpu()).resolves.toEqual({available: false, info: ''});
        }
        vi.stubGlobal('navigator', {
            gpu: {
                requestAdapter: async () => ({
                    info: {vendor: 'gpu'},
                    limits: {
                        maxStorageBufferBindingSize: 128 * 1024 * 1024,
                        maxBufferSize: 256 * 1024 * 1024,
                        maxComputeWorkgroupStorageSize: 16_384,
                    },
                }),
            },
        });
        await expect(probeWebGpu()).resolves.toEqual({available: true, info: 'gpu'});
    });

    it('reports shader-f16 accurately on probeWebGpuAdapter without affecting probeWebGpu', async () => {
        const makeNav = (adapter: Record<string, unknown> | null) => ({
            gpu: {requestAdapter: vi.fn().mockResolvedValue(adapter)},
        });
        await expect(probeWebGpuAdapter(makeNav({info: {vendor: 'apple'}, features: {has: (f: string) => f === 'shader-f16'}})))
            .resolves.toEqual({available: true, f16: true, info: 'apple'});
        await expect(probeWebGpuAdapter(makeNav({info: {vendor: 'intel'}, features: {has: () => false}})))
            .resolves.toEqual({available: true, f16: false, info: 'intel'});
        await expect(probeWebGpuAdapter(makeNav({info: {vendor: 'no-features'}})))
            .resolves.toEqual({available: true, f16: false, info: 'no-features'});
        await expect(probeWebGpuAdapter(makeNav({isFallbackAdapter: true, features: {has: () => true}})))
            .resolves.toEqual({available: false, f16: false, info: ''});
        await expect(probeWebGpuAdapter(makeNav({limits: {maxBufferSize: 64}, features: {has: () => true}})))
            .resolves.toEqual({available: false, f16: false, info: ''});
        await expect(probeWebGpuAdapter(makeNav(null)))
            .resolves.toEqual({available: false, f16: false, info: ''});
    });

    it('memoizes getCachedWebGpuAdapterProbe and short-circuits via cross-engine GPU failure ledger', async () => {
        const requestAdapter = vi.fn().mockResolvedValue({
            info: {vendor: 'apple', architecture: 'metal'},
            features: {has: (f: string) => f === 'shader-f16'},
        });
        vi.stubGlobal('navigator', {gpu: {requestAdapter}});

        const first = await getCachedWebGpuAdapterProbe();
        const second = await getCachedWebGpuAdapterProbe();
        expect(first).toEqual({available: true, f16: true, info: 'apple / metal'});
        expect(second).toEqual(first);
        expect(requestAdapter).toHaveBeenCalledTimes(1);

        // Explicit navigatorOverride bypasses memoized cache without polluting it
        const overrideAdapter = vi.fn().mockResolvedValue({info: {vendor: 'override'}});
        await expect(getCachedWebGpuAdapterProbe({gpu: {requestAdapter: overrideAdapter}}))
            .resolves.toEqual({available: true, f16: false, info: 'override'});
        expect(requestAdapter).toHaveBeenCalledTimes(1);

        // Specific adapter failure marks only that adapter failed
        markWebGpuBackendFailed('device-lost', 'Apple / Metal');
        expect(isWebGpuBackendFailed('apple / metal')).toBe(true);
        expect(isWebGpuBackendFailed('nvidia / rtx')).toBe(false);
        expect(isWebGpuBackendFailed()).toBe(false);
        await expect(getCachedWebGpuAdapterProbe()).resolves.toEqual({available: false, f16: false, info: ''});

        // Global failure ledger short-circuits before calling requestAdapter
        resetWebGpuProbeCache();
        markWebGpuBackendFailed('');
        expect(isWebGpuBackendFailed()).toBe(true);
        expect(isWebGpuBackendFailed('any-gpu')).toBe(true);
        requestAdapter.mockClear();
        await expect(getCachedWebGpuAdapterProbe()).resolves.toEqual({available: false, f16: false, info: ''});
        expect(requestAdapter).not.toHaveBeenCalled();

        resetWebGpuProbeCache();
        expect(isWebGpuBackendFailed()).toBe(false);
    });
});
