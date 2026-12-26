/**
 * @file tests/edgeAiResourceHubLifecycle.test.ts
 * 文件职责：在真实 Vue SFC 渲染与生命周期下验证端侧 AI 资源中心的无嵌套单层分组布局、内联硬件详情抽屉、平铺模型清单、两步确认清理、模型动作与失活保护。
 * 主要内容：使用 linkedom 与 vue.createRenderer 挂载 EdgeAiResourceHub.vue，覆盖无镜像配置 UI 契约、快照加载与骨架重试、硬件详情内联展开/收起与强制探测、平铺模型清单与传输进度 ARIA、模型 prepare/pause/cancel/remove、静默轮询与 3 秒切换缓存、两步确认空闲清理（取消/Escape/8 秒超时/请求中保护）、零硬编码 hex 与无卡片套娃校验以及失活后忽略迟到回复。
 * 模块边界：只替换 browser.runtime.sendMessage 与 Element Plus 轻量控件壳，保持 Vue 组件模板、状态机与 tokens.css 约束真实执行。
 */

import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import * as vue from 'vue';
import {
    EDGE_AI_CLEAR_ALL_MESSAGE,
    EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
    EDGE_AI_HUB_SNAPSHOT_MESSAGE,
    type EdgeResourceHubSnapshot,
} from '@/src/core/edge-ai/types';
import EdgeAiResourceHub from '@/src/features/settings/ui/EdgeAiResourceHub.vue';

const sendMessageMock = vi.hoisted(() => vi.fn());
vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            sendMessage: sendMessageMock,
        },
    },
}));
vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}));

function sampleSnapshot(overrides: Partial<EdgeResourceHubSnapshot> = {}): EdgeResourceHubSnapshot {
    return {
        generatedAt: 1000,
        hardware: {
            webgpu: true,
            webgpuF16: true,
            wasmSimd: true,
            wasmJspi: true,
            wasmMemory64: false,
            sharedArrayBuffer: true,
            hardwareConcurrency: 8,
            deviceMemoryGb: 16,
            recommendedThreads: 4,
            browserTranslationApi: true,
            probedAt: 1000,
        },
        storage: {
            quotaBytes: 2_000_000_000,
            usageBytes: 500_000_000,
            availableBytes: 1_500_000_000,
            edgeUsedBytes: 270_000_000,
            byEngine: {
                'local-translation': 239_000_000,
                'local-ocr': 31_000_000,
                'local-tts': 0,
                'local-asr': 0,
            },
            ratio: 0.25,
        },
        preference: 'auto',
        customMirrorUrl: '',
        mirrors: [
            {id: 'huggingface', origin: 'https://huggingface.co', reachable: true, latencyMs: 120, probedAt: 1000},
            {id: 'hf-mirror', origin: 'https://hf-mirror.com', reachable: true, latencyMs: 35, probedAt: 1000},
        ],
        items: [
            {
                id: 'local-translation:fluentread/opus-zh-en',
                engine: 'local-translation',
                modelId: 'fluentread/opus-zh-en',
                label: 'OPUS-MT Chinese / English',
                phase: 'ready',
                downloaded: true,
                downloadedBytes: 239_000_000,
                totalBytes: 239_000_000,
                canPause: true,
                canCancel: false,
                canRemove: true,
            },
            {
                id: 'local-translation:tencent/Hy-MT3-1.8B-GGUF',
                engine: 'local-translation',
                modelId: 'tencent/Hy-MT3-1.8B-GGUF',
                label: 'Hy-MT3 1.8B',
                phase: 'downloading',
                downloaded: false,
                downloadedBytes: 600_000_000,
                totalBytes: 1_348_000_000,
                bytesPerSecond: 12_500_000,
                canPause: true,
                canCancel: false,
                canRemove: true,
            },
            {
                id: 'local-tts:kokoro-v1.1-zh',
                engine: 'local-tts',
                modelId: 'kokoro-v1.1-zh',
                label: 'Kokoro TTS',
                phase: 'downloading',
                downloaded: false,
                downloadedBytes: 50_000_000,
                totalBytes: 343_000_000,
                canPause: false,
                canCancel: true,
                canRemove: true,
            },
            {
                id: 'local-asr:small',
                engine: 'local-asr',
                modelId: 'small',
                label: 'Whisper Small',
                phase: 'idle',
                downloaded: false,
                downloadedBytes: 0,
                totalBytes: 250_000_000,
                canPause: false,
                canCancel: true,
                canRemove: true,
            },
            {
                id: 'local-ocr:ocr',
                engine: 'local-ocr',
                modelId: 'ocr',
                label: 'PaddleOCR v6',
                phase: 'ready',
                downloaded: true,
                downloadedBytes: 31_000_000,
                totalBytes: 31_000_000,
                canPause: false,
                canCancel: false,
                canRemove: true,
            },
            {
                id: 'local-ocr:inpainting',
                engine: 'local-ocr',
                modelId: 'inpainting',
                label: 'LaMa Inpainting',
                phase: 'idle',
                downloaded: false,
                downloadedBytes: 0,
                totalBytes: 51_000_000,
                canPause: false,
                canCancel: false,
                canRemove: true,
            },
        ],
        ...overrides,
    };
}

let app: vue.App | undefined;
let hubVm: any;
let document: Document;
let root: HTMLElement;
let props: {active: boolean};
let events: Map<Element, Record<string, (...args: unknown[]) => void>>;

async function settle(): Promise<void> {
    await vue.nextTick();
    await Promise.resolve();
    await vue.nextTick();
}

beforeEach(() => {
    document = parseHTML('<html><body><div id="app"></div></body></html>').document as unknown as Document;
    events = new Map();
    sendMessageMock.mockReset();
});

afterEach(async () => {
    app?.unmount();
    app = undefined;
    await settle();
});

async function mountHub(active = true): Promise<void> {
    props = vue.reactive({active});
    const renderer = vue.createRenderer({
        patchProp(el: any, key: string, _before: unknown, value: any) {
            const handlers = events.get(el) ?? {};
            events.set(el, handlers);
            if (/^on[A-Z]/u.test(key)) {
                handlers[key] = value;
                return;
            }
            if (key === 'style' && value && typeof value === 'object') {
                el.setAttribute('style', Object.entries(value).map(([k, v]) => `${k}:${v}`).join(';'));
                return;
            }
            if (key.startsWith('aria-') && typeof value === 'boolean') {
                el.setAttribute(key, String(value));
                return;
            }
            if (value === false || value === undefined || value === null) el.removeAttribute(key);
            else el.setAttribute(key, String(value));
        },
        insert: (child: any, parent: any, anchor: any = null) => parent.insertBefore(child, anchor),
        remove: (node: any) => node.parentNode?.removeChild(node),
        createElement: tag => document.createElement(tag),
        createText: value => document.createTextNode(value),
        createComment: value => document.createComment(value),
        setText: (node: any, value) => { node.nodeValue = value; },
        setElementText: (el: any, value) => { el.textContent = value; },
        parentNode: (node: any) => node.parentNode,
        nextSibling: (node: any) => node.nextSibling,
        querySelector: selector => document.querySelector(selector),
        setScopeId: () => {},
        cloneNode: (node: any) => node.cloneNode(true),
        insertStaticContent: (html: string, parent: any, anchor: any) => {
            const template = document.createElement('template');
            template.innerHTML = html;
            const first = template.content.firstChild!;
            const last = template.content.lastChild!;
            parent.insertBefore(template.content, anchor);
            return [first, last];
        },
    });
    app = renderer.createApp({
        setup: () => () => vue.h(EdgeAiResourceHub, {
            ...props,
            ref: (vm: any) => { hubVm = vm; },
        }),
    });
    app.component('el-button', {
        props: ['disabled', 'loading', 'type', 'size'],
        setup(btnProps: any, {attrs, slots}: any) {
            return () => vue.h('button', {...attrs, 'data-btn-type': btnProps.type, disabled: btnProps.disabled}, slots.default?.());
        },
    });
    root = document.getElementById('app')!;
    app.mount(root);
    await settle();
}

function clickTestId(testId: string): void {
    const el = root.querySelector(`[data-testid="${testId}"]`);
    expect(el, testId).not.toBeNull();
    events.get(el!)?.onClick?.();
}

function clickAction(actionKey: string): void {
    const el = root.querySelector(`[data-action="${actionKey}"]`);
    expect(el, actionKey).not.toBeNull();
    events.get(el!)?.onClick?.();
}

describe('EdgeAiResourceHub Vue lifecycle and token discipline', () => {
    it('omits mirror UI, renders aligned overview with full-width hardware drawer and compact model tile grid, and executes actions & two-step clear', async () => {
        const snap = sampleSnapshot();
        sendMessageMock.mockImplementation(async (message: Record<string, unknown>) => {
            if (message.type === EDGE_AI_HUB_SNAPSHOT_MESSAGE) return {success: true, snapshot: snap};
            if (message.type === EDGE_AI_DOWNLOAD_ACTION_MESSAGE) return {success: true, snapshot: snap};
            if (message.type === EDGE_AI_CLEAR_ALL_MESSAGE) {
                return {
                    success: true,
                    removed: ['local-translation:fluentread/opus-zh-en', 'local-ocr:ocr'],
                    skipped: ['local-tts:kokoro-v1.1-zh'],
                    snapshot: sampleSnapshot({
                        items: [],
                        storage: {
                            quotaBytes: null,
                            usageBytes: null,
                            availableBytes: null,
                            edgeUsedBytes: 0,
                            byEngine: {
                                'local-translation': 0,
                                'local-ocr': 0,
                                'local-tts': 0,
                                'local-asr': 0,
                            },
                            ratio: null,
                        },
                    }),
                };
            }
            return {success: false};
        });

        await mountHub(true);

        // Mirror/download-source settings UI is completely removed
        expect(root.querySelector('[data-testid="edge-mirror-card"]')).toBeNull();
        expect(root.querySelector('[data-testid="edge-mirror-probe"]')).toBeNull();
        expect(root.querySelector('[data-testid="edge-custom-mirror-input"]')).toBeNull();

        // Compact hardware readiness summary + inline collapsible hardware details drawer belonging directly to Runtime row
        const hwCard = root.querySelector('[data-testid="edge-hardware-card"]')!;
        expect(root.querySelector('[data-testid="edge-hardware-verdict"]')?.textContent).toContain('edgeAi.hardware.statusGpu');
        expect(root.querySelector('[data-testid="edge-hardware-facts"]')?.textContent).toContain('WebGPU');
        expect(root.querySelector('[data-testid="edge-hardware-facts"]')?.textContent).toContain('edgeAi.hardware.builtinReady');
        expect(root.querySelectorAll('section.settings-group').length).toBe(2);

        const hwToggle = hwCard.querySelector('[data-testid="edge-hw-details-toggle"]')!;
        const hwDrawer = hwCard.querySelector('[data-testid="edge-hw-details"]')!;
        expect(hwToggle).not.toBeNull();
        expect(hwDrawer).not.toBeNull();
        expect(hwDrawer.querySelector('h4')).toBeNull();
        expect(hwToggle.getAttribute('aria-expanded')).toBe('false');
        expect(hwToggle.getAttribute('aria-controls')).toBe('edge-hw-details-drawer');
        expect(hwDrawer.hasAttribute('hidden')).toBe(true);
        // Hardware badges remain in DOM even while collapsed (Safari & accessibility contract)
        expect(hwDrawer.querySelector('[data-hw-badge="webgpu"]')?.className).toContain('is-ready');
        expect(hwDrawer.querySelector('[data-hw-badge="chrome-builtin"]')).not.toBeNull();

        clickTestId('edge-hw-details-toggle');
        await settle();
        expect(hwToggle.getAttribute('aria-expanded')).toBe('true');
        expect(hwDrawer.hasAttribute('hidden')).toBe(false);
        expect(hwToggle.querySelector('.edge-hw-chevron')?.className).toContain('is-open');

        // Force hardware refresh inside drawer
        clickTestId('edge-hardware-refresh');
        await settle();
        expect(sendMessageMock).toHaveBeenCalledWith({
            type: EDGE_AI_HUB_SNAPSHOT_MESSAGE,
            forceHardwareRefresh: true,
        });

        // Collapse hardware details drawer again
        clickTestId('edge-hw-details-toggle');
        await settle();
        expect(hwToggle.getAttribute('aria-expanded')).toBe('false');
        expect(hwDrawer.hasAttribute('hidden')).toBe(true);

        // Storage bar segments are proportional to local edge usage (summing to 100%)
        const transSeg = root.querySelector('[data-engine-segment="local-translation"]');
        const ocrSeg = root.querySelector('[data-engine-segment="local-ocr"]');
        expect(transSeg).not.toBeNull();
        expect(ocrSeg).not.toBeNull();
        const transPct = Number.parseFloat(transSeg?.getAttribute('style')?.match(/width:([\d.]+)%/)?.[1] ?? '0');
        const ocrPct = Number.parseFloat(ocrSeg?.getAttribute('style')?.match(/width:([\d.]+)%/)?.[1] ?? '0');
        expect(transPct + ocrPct).toBeCloseTo(100, 1);

        // Compact multi-column model tile grid rendering, semantic icons, on-demand OCR chip & category filter
        expect(root.querySelector('[data-testid="edge-inventory-count"]')?.textContent).toContain('"ready":2');
        expect(root.querySelectorAll('ul.edge-model-grid').length).toBe(4);
        const tiles = root.querySelectorAll('li.edge-model-tile');
        expect(tiles.length).toBe(6);

        const readyTile = root.querySelector('[data-model-row="local-translation:fluentread/opus-zh-en"]')!;
        expect(readyTile.getAttribute('data-tile-phase')).toBe('ready');
        expect(readyTile.querySelector('[data-icon-kind]')?.getAttribute('data-icon-kind')).toBe('translate');
        expect(readyTile.querySelector('.edge-tile-name')?.getAttribute('title')).toBe('OPUS-MT Chinese / English');
        expect(readyTile.querySelector('.edge-tile-metric')?.textContent?.trim()).toBe('227.9 MB');
        expect(readyTile.querySelector('.edge-model-stats')).toBeNull();
        expect(readyTile.querySelector('[role="progressbar"]')).toBeNull();

        const downloadingTile = root.querySelector('[data-model-row="local-translation:tencent/Hy-MT3-1.8B-GGUF"]')!;
        expect(downloadingTile.getAttribute('data-tile-phase')).toBe('downloading');
        expect(downloadingTile.querySelector('[data-icon-kind]')?.getAttribute('data-icon-kind')).toBe('llm');
        expect(downloadingTile.querySelector('.edge-tile-metric')?.textContent?.trim()).toBe('45%');
        expect(downloadingTile.querySelector('.edge-model-stats')?.textContent).toContain('1.26 GB');
        expect(downloadingTile.querySelector('.edge-model-stats')?.textContent).toContain('11.9 MB/s');
        const progressBar = downloadingTile.querySelector('[role="progressbar"]')!;
        expect(progressBar.getAttribute('aria-valuemin')).toBe('0');
        expect(progressBar.getAttribute('aria-valuemax')).toBe('100');
        expect(progressBar.getAttribute('aria-valuenow')).toBe('45');
        expect(progressBar.getAttribute('aria-label')).toBe('Hy-MT3 1.8B');

        const onDemandTile = root.querySelector('[data-model-row="local-ocr:inpainting"]')!;
        expect(onDemandTile.querySelector('[data-icon-kind]')?.getAttribute('data-icon-kind')).toBe('ocr');
        expect(onDemandTile.querySelector('[data-testid="edge-ondemand-tag"]')?.textContent).toContain('edgeAi.phase.onDemand');
        expect(onDemandTile.querySelector('[data-action]')).toBeNull();
        expect(root.querySelector('[data-model-row="local-tts:kokoro-v1.1-zh"] [data-icon-kind]')?.getAttribute('data-icon-kind')).toBe('tts');
        expect(root.querySelector('[data-model-row="local-asr:small"] [data-icon-kind]')?.getAttribute('data-icon-kind')).toBe('asr');

        // Interactive engine filter bar narrows visibleGroups and resets cleanly to all
        const filterBar = root.querySelector('[data-testid="edge-engine-filter"]')!;
        const allFilterBtn = filterBar.querySelector('[data-filter="all"]')!;
        const ocrFilterBtn = filterBar.querySelector('[data-filter="local-ocr"]')!;
        expect(allFilterBtn.getAttribute('aria-selected')).toBe('true');
        expect(ocrFilterBtn.getAttribute('aria-selected')).toBe('false');
        events.get(ocrFilterBtn)?.onClick?.();
        await settle();
        expect(ocrFilterBtn.getAttribute('aria-selected')).toBe('true');
        expect(allFilterBtn.getAttribute('aria-selected')).toBe('false');
        expect(root.querySelectorAll('.edge-engine-group').length).toBe(1);
        expect(root.querySelector('[data-engine-group="local-ocr"]')).not.toBeNull();
        events.get(allFilterBtn)?.onClick?.();
        await settle();
        expect(allFilterBtn.getAttribute('aria-selected')).toBe('true');
        expect(root.querySelectorAll('.edge-engine-group').length).toBe(4);

        // Restrained download CTA (not screaming primary) & exact action payloads without mirror override fields
        const prepareBtn = root.querySelector('[data-action="prepare:local-asr:small"]');
        expect(prepareBtn?.getAttribute('data-btn-type')).toBeNull();
        expect(prepareBtn?.getAttribute('class')).toContain('is-download');
        sendMessageMock.mockClear();
        clickAction('prepare:local-asr:small');
        await settle();
        expect(sendMessageMock).toHaveBeenCalledWith({
            type: EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
            engine: 'local-asr',
            modelId: 'small',
            action: 'prepare',
        });

        clickAction('pause:local-translation:tencent/Hy-MT3-1.8B-GGUF');
        await settle();
        expect(sendMessageMock).toHaveBeenCalledWith({
            type: EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
            engine: 'local-translation',
            modelId: 'tencent/Hy-MT3-1.8B-GGUF',
            action: 'pause',
        });

        clickAction('cancel:local-tts:kokoro-v1.1-zh');
        await settle();
        expect(sendMessageMock).toHaveBeenCalledWith({
            type: EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
            engine: 'local-tts',
            modelId: 'kokoro-v1.1-zh',
            action: 'cancel',
        });

        clickAction('remove:local-ocr:ocr');
        await settle();
        expect(sendMessageMock).toHaveBeenCalledWith({
            type: EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
            engine: 'local-ocr',
            modelId: 'ocr',
            action: 'remove',
        });

        // Two-step confirmed clear idle models (cancel first, then confirm)
        clickTestId('edge-clear-idle');
        await settle();
        expect(root.querySelector('[data-testid="edge-clear-confirm"]')).not.toBeNull();
        expect(root.querySelector('[data-testid="edge-clear-hint"]')).not.toBeNull();
        clickTestId('edge-clear-cancel');
        await settle();
        expect(root.querySelector('[data-testid="edge-clear-confirm"]')).toBeNull();

        clickTestId('edge-clear-idle');
        await settle();
        clickTestId('edge-clear-confirm');
        await settle();
        expect(root.querySelector('[data-testid="edge-hub-status"]')?.textContent).toContain('edgeAi.storage.clearDone');
        expect(root.querySelector('[data-testid="edge-inventory-empty"]')).not.toBeNull();
        expect(root.querySelector('[data-testid="edge-storage-empty"]')).not.toBeNull();
        expect(root.querySelector('[data-testid="edge-storage-summary"]')?.textContent).toContain('edgeAi.storage.summaryNoQuota');
    });

    it('surfaces load/action/clear errors, covers hardware readiness variants, and discards late responses after deactivation', async () => {
        sendMessageMock.mockResolvedValueOnce({success: false});
        await mountHub(true);
        expect(root.querySelector('[data-testid="edge-hub-error"]')?.textContent).toContain('edgeAi.error.loadFailed');
        expect(root.querySelector('[data-testid="edge-hardware-card"]')).toBeNull();
        expect(hubVm?.$.setupState.idleRemovableCount).toBe(0);

        sendMessageMock.mockRejectedValueOnce(new Error('runtime gone'));
        clickTestId('edge-hub-refresh');
        await settle();
        expect(root.querySelector('[data-testid="edge-hub-error"]')?.textContent).toContain('edgeAi.error.loadFailed');

        // Load valid snapshot (CPU-only WASM SIMD, unknown memory, no builtin, 0 totalBytes & KB bytes formatting)
        sendMessageMock.mockResolvedValueOnce({
            success: true,
            snapshot: sampleSnapshot({
                hardware: {
                    ...sampleSnapshot().hardware,
                    webgpu: false,
                    wasmSimd: true,
                    deviceMemoryGb: null,
                    browserTranslationApi: false,
                },
                mirrors: [],
                items: [{
                    id: 'local-asr:tiny',
                    engine: 'local-asr',
                    modelId: 'tiny',
                    label: 'Whisper Tiny',
                    phase: 'downloading',
                    downloaded: false,
                    downloadedBytes: 512,
                    totalBytes: 0,
                    canPause: false,
                    canCancel: true,
                    canRemove: true,
                }, {
                    id: 'local-ocr:ocr',
                    engine: 'local-ocr',
                    modelId: 'ocr',
                    label: 'OCR',
                    phase: 'ready',
                    downloaded: true,
                    downloadedBytes: 2048,
                    totalBytes: 2048,
                    canPause: false,
                    canCancel: false,
                    canRemove: true,
                }],
            }),
        });
        clickTestId('edge-hub-refresh');
        await settle();
        expect(root.querySelector('[data-testid="edge-hardware-verdict"]')?.textContent).toContain('edgeAi.hardware.statusCpu');
        expect(root.querySelector('[data-testid="edge-hardware-facts"]')?.textContent).toBe('WASM SIMD');
        expect(root.querySelector('[data-hw-badge="memory"]')?.textContent).toContain('edgeAi.hardware.unknownMemory');
        expect(root.querySelector('[data-model-row="local-asr:tiny"] .edge-tile-metric')?.textContent?.trim()).toBe('0%');
        expect(root.querySelector('[data-model-row="local-asr:tiny"] .edge-model-stats')?.textContent).toContain('512 B / 0 B');
        expect(root.querySelector('[data-model-row="local-ocr:ocr"] .edge-tile-metric')?.textContent?.trim()).toBe('2.0 KB');

        // Basic mode hardware readiness (no WebGPU, no WASM SIMD)
        sendMessageMock.mockResolvedValueOnce({
            success: true,
            snapshot: sampleSnapshot({
                hardware: {
                    ...sampleSnapshot().hardware,
                    webgpu: false,
                    wasmSimd: false,
                    deviceMemoryGb: null,
                    browserTranslationApi: false,
                },
                mirrors: [],
                items: [{
                    id: 'local-asr:tiny',
                    engine: 'local-asr',
                    modelId: 'tiny',
                    label: 'Whisper Tiny',
                    phase: 'downloading',
                    downloaded: false,
                    downloadedBytes: 512,
                    totalBytes: 0,
                    canPause: false,
                    canCancel: true,
                    canRemove: true,
                }, {
                    id: 'local-ocr:ocr',
                    engine: 'local-ocr',
                    modelId: 'ocr',
                    label: 'OCR',
                    phase: 'ready',
                    downloaded: true,
                    downloadedBytes: 2048,
                    totalBytes: 2048,
                    canPause: false,
                    canCancel: false,
                    canRemove: true,
                }],
            }),
        });
        clickTestId('edge-hub-refresh');
        await settle();
        expect(root.querySelector('[data-testid="edge-hardware-verdict"]')?.textContent).toContain('edgeAi.hardware.statusBasic');
        expect(root.querySelector('[data-testid="edge-hardware-facts"]')?.textContent).toBe('WASM');

        sendMessageMock.mockResolvedValueOnce({success: false});
        clickAction('cancel:local-asr:tiny');
        await settle();
        expect(root.querySelector('[data-testid="edge-hub-error"]')?.textContent).toContain('edgeAi.error.actionFailed');

        sendMessageMock.mockRejectedValueOnce(new Error('fail'));
        clickAction('cancel:local-asr:tiny');
        await settle();
        expect(root.querySelector('[data-testid="edge-hub-error"]')?.textContent).toContain('edgeAi.error.actionFailed');

        clickTestId('edge-clear-idle');
        await settle();
        sendMessageMock.mockResolvedValueOnce({success: false});
        clickTestId('edge-clear-confirm');
        await settle();
        expect(root.querySelector('[data-testid="edge-hub-error"]')?.textContent).toContain('edgeAi.error.actionFailed');

        sendMessageMock.mockRejectedValueOnce(new Error('clear crash'));
        clickTestId('edge-clear-confirm');
        await settle();
        expect(root.querySelector('[data-testid="edge-hub-error"]')?.textContent).toContain('edgeAi.error.actionFailed');

        // Deactivation invalidates in-flight resolved and rejected responses, and re-activation reloads
        let resolveLate!: (value: unknown) => void;
        sendMessageMock.mockImplementationOnce(() => new Promise(resolve => { resolveLate = resolve; }));
        clickTestId('edge-hub-refresh');
        props.active = false;
        await settle();
        resolveLate({success: true, snapshot: sampleSnapshot({items: []})});
        await settle();
        expect(root.querySelector('[data-testid="edge-inventory-empty"]')).toBeNull();

        // Re-activating triggers watch(active) -> loadSnapshot; test late rejection on deactivation + sparse clear response
        let rejectLate!: (reason: unknown) => void;
        sendMessageMock.mockImplementationOnce(() => new Promise((_res, rej) => { rejectLate = rej; }));
        props.active = true;
        await settle();
        props.active = false;
        await settle();
        rejectLate(new Error('late error'));
        await settle();

        // Mounting inactive skips initial load, then activating loads and handles clear response without removed/skipped arrays
        app?.unmount();
        app = undefined;
        await settle();
        sendMessageMock.mockReset();
        await mountHub(false);
        expect(sendMessageMock).not.toHaveBeenCalled();

        sendMessageMock.mockResolvedValueOnce({success: true, snapshot: sampleSnapshot()});
        props.active = true;
        await settle();
        clickTestId('edge-clear-idle');
        await settle();
        sendMessageMock.mockResolvedValueOnce({success: true, snapshot: sampleSnapshot({items: []})});
        clickTestId('edge-clear-confirm');
        await settle();
        expect(root.querySelector('[data-testid="edge-hub-status"]')?.textContent).toContain('"removed":0');

        // Starting a long-running prepare on canCancel item immediately shows downloading phase and keeps Cancel & Refresh enabled (no deadlock)
        sendMessageMock.mockResolvedValueOnce({success: true, snapshot: sampleSnapshot()});
        clickTestId('edge-hub-refresh');
        await settle();
        let resolvePrepare!: (value: unknown) => void;
        sendMessageMock.mockImplementationOnce(() => new Promise(resolve => { resolvePrepare = resolve; }));
        clickAction('prepare:local-asr:small');
        await settle();
        const asrTile = root.querySelector('[data-model-row="local-asr:small"]');
        expect(asrTile?.querySelector('[data-phase]')?.getAttribute('data-phase')).toBe('downloading');
        const cancelBtn = root.querySelector('[data-action="cancel:local-asr:small"]');
        expect(cancelBtn).not.toBeNull();
        expect(cancelBtn?.hasAttribute('disabled')).toBe(false);
        expect(root.querySelector('[data-testid="edge-hub-refresh"]')?.hasAttribute('disabled')).toBe(false);

        sendMessageMock.mockResolvedValueOnce({success: true, snapshot: sampleSnapshot()});
        clickAction('cancel:local-asr:small');
        await settle();
        expect(sendMessageMock).toHaveBeenCalledWith({
            type: EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
            engine: 'local-asr',
            modelId: 'small',
            action: 'cancel',
        });
        resolvePrepare({success: true, snapshot: sampleSnapshot()});
        await settle();
    });

    it('uses tokens.css variables exclusively with zero hardcoded hex colors, enforces single-layer layout CSS without nested cards, and excludes edge-ai from userscript options nav', () => {
        for (const path of [
            'src/features/settings/ui/EdgeAiResourceHub.vue',
            'src/features/settings/ui/services/SmartRoutingSettings.vue',
        ]) {
            const source = readFileSync(resolve(process.cwd(), path), 'utf8');
            const style = source.match(/<style\b[^>]*>([\s\S]*?)<\/style>/u)?.[1] ?? '';
            expect(style, path).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
            expect(style, path).toContain('var(--fr-');
        }
        const edgeHubStyle = readFileSync(resolve(process.cwd(), 'src/features/settings/ui/EdgeAiResourceHub.vue'), 'utf8')
            .match(/<style\b[^>]*>([\s\S]*?)<\/style>/u)?.[1] ?? '';
        expect(edgeHubStyle).not.toContain('.edge-card');
        expect(edgeHubStyle).toMatch(/\.edge-overview-row\s*\+\s*\.edge-overview-row::before\s*\{[^}]*height:\s*1px;/su);
        expect(edgeHubStyle).toMatch(/\.edge-hw-drawer\[hidden\]\s*\{[^}]*display:\s*none;/su);
        expect(edgeHubStyle).toMatch(/\.edge-model-grid\s*\{[^}]*display:\s*grid;/su);
        const optionsApp = readFileSync(resolve(process.cwd(), 'src/app/options/OptionsApp.vue'), 'utf8');
        expect(optionsApp).toContain("entry.id !== 'edge-ai'");
    });

    it('covers cancel/pause error suppression, silent polling, 3s tab staleness, skeleton/retry, paused partial stats, and idle-clear safety', async () => {
        vi.useFakeTimers();
        try {
            // 1. Initial loading skeleton while initial snapshot is pending, then failure with inline Retry button
            let resolveInit!: (value: unknown) => void;
            sendMessageMock.mockImplementationOnce(() => new Promise(resolve => { resolveInit = resolve; }));
            await mountHub(true);
            expect(root.querySelector('[data-testid="edge-hub-skeleton"]')).not.toBeNull();
            resolveInit({success: false});
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-skeleton"]')).toBeNull();
            expect(root.querySelector('[data-testid="edge-hub-retry"]')).not.toBeNull();

            // Retry recovers with active transfer snapshot
            const transferringSnap = sampleSnapshot();
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: transferringSnap});
            clickTestId('edge-hub-retry');
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')).toBeNull();

            // Verify progressbar ARIA
            const progressBar = root.querySelector('[role="progressbar"]');
            expect(progressBar?.getAttribute('aria-valuenow')).toBe('45');

            // Poll #1: success response updates progress silently without error banner
            sendMessageMock.mockResolvedValueOnce({
                success: true,
                snapshot: sampleSnapshot(),
            });
            await vi.advanceTimersByTimeAsync(1200);
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')).toBeNull();

            // Poll #2: non-success response and missing snapshot response silently reschedule without error banner
            sendMessageMock.mockResolvedValueOnce({success: false});
            await vi.advanceTimersByTimeAsync(1200);
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')).toBeNull();

            sendMessageMock.mockResolvedValueOnce({success: true});
            await vi.advanceTimersByTimeAsync(1200);
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')).toBeNull();

            // Poll #3: rejection silently reschedules without error banner
            sendMessageMock.mockRejectedValueOnce(new Error('transient poll failure'));
            await vi.advanceTimersByTimeAsync(1200);
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')).toBeNull();

            // Poll #4: in-flight poll discarded when deactivated
            let resolveStalePoll!: (value: unknown) => void;
            sendMessageMock.mockImplementationOnce(() => new Promise(resolve => { resolveStalePoll = resolve; }));
            await vi.advanceTimersByTimeAsync(1200);
            await settle();
            props.active = false;
            await settle();
            resolveStalePoll({success: true, snapshot: sampleSnapshot({items: []})});
            await settle();
            expect(root.querySelector('[data-testid="edge-inventory-empty"]')).toBeNull();

            // Re-activate with idle-only snapshot (zero active transfers, zero idle removable items despite used bytes > 0)
            const idleNonRemovableSnap = sampleSnapshot({
                items: [{
                    id: 'local-ocr:ocr',
                    engine: 'local-ocr',
                    modelId: 'ocr',
                    label: 'PaddleOCR v6',
                    phase: 'ready',
                    downloaded: true,
                    downloadedBytes: 31_000_000,
                    totalBytes: 31_000_000,
                    canPause: false,
                    canCancel: false,
                    canRemove: false,
                }],
            });
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: idleNonRemovableSnap});
            props.active = true;
            await settle();
            expect(root.querySelector('[data-testid="edge-clear-idle"]')?.hasAttribute('disabled')).toBe(true);

            // 3,000ms tab-switch staleness guard skips reload when fresh & idle, and reloads once stale
            const callsBeforeSwitch = sendMessageMock.mock.calls.length;
            props.active = false;
            await settle();
            props.active = true;
            await settle();
            expect(sendMessageMock.mock.calls.length).toBe(callsBeforeSwitch);

            await vi.advanceTimersByTimeAsync(3100);
            const idleRemovableSnap = sampleSnapshot({
                items: [{
                    id: 'local-asr:small',
                    engine: 'local-asr',
                    modelId: 'small',
                    label: 'Whisper Small',
                    phase: 'idle',
                    downloaded: false,
                    downloadedBytes: 0,
                    totalBytes: 250_000_000,
                    canPause: false,
                    canCancel: true,
                    canRemove: true,
                }, {
                    id: 'local-ocr:ocr',
                    engine: 'local-ocr',
                    modelId: 'ocr',
                    label: 'PaddleOCR v6',
                    phase: 'ready',
                    downloaded: true,
                    downloadedBytes: 31_000_000,
                    totalBytes: 31_000_000,
                    canPause: false,
                    canCancel: false,
                    canRemove: true,
                }],
            });
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: idleRemovableSnap});
            props.active = false;
            await settle();
            props.active = true;
            await settle();
            expect(sendMessageMock.mock.calls.length).toBe(callsBeforeSwitch + 1);

            // Two-step clear supports Escape dismissal and 8-second auto-reset timer
            clickTestId('edge-clear-idle');
            await settle();
            expect(root.querySelector('[data-testid="edge-clear-confirm"]')).not.toBeNull();
            const clearControls = root.querySelector('.edge-clear-controls')!;
            events.get(clearControls)?.onKeydown?.({key: 'Escape'});
            await settle();
            expect(root.querySelector('[data-testid="edge-clear-confirm"]')).toBeNull();

            clickTestId('edge-clear-idle');
            await settle();
            expect(root.querySelector('[data-testid="edge-clear-confirm"]')).not.toBeNull();
            await vi.advanceTimersByTimeAsync(8000);
            await settle();
            expect(root.querySelector('[data-testid="edge-clear-confirm"]')).toBeNull();

            // Cancel suppresses false error banner when aborted prepare settles with {success: false} or rejects
            let resolveAbortedPrepare!: (value: unknown) => void;
            sendMessageMock.mockImplementationOnce(() => new Promise(resolve => { resolveAbortedPrepare = resolve; }));
            clickAction('prepare:local-asr:small');
            await settle();
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: idleRemovableSnap});
            clickAction('cancel:local-asr:small');
            await settle();
            resolveAbortedPrepare({success: false});
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')).toBeNull();
            expect(root.querySelector('[data-testid="edge-hub-status"]')?.textContent).toContain('edgeAi.status.cancelled');

            let rejectAbortedPrepare!: (reason: unknown) => void;
            sendMessageMock.mockImplementationOnce(() => new Promise((_res, rej) => { rejectAbortedPrepare = rej; }));
            clickAction('prepare:local-asr:small');
            await settle();
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: idleRemovableSnap});
            clickAction('cancel:local-asr:small');
            await settle();
            rejectAbortedPrepare(new Error('aborted'));
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')).toBeNull();
            expect(root.querySelector('[data-testid="edge-hub-status"]')?.textContent).toContain('edgeAi.status.cancelled');

            // Genuine (non-cancelled) prepare failure still surfaces edgeAi.error.actionFailed
            sendMessageMock.mockResolvedValueOnce({success: false});
            clickAction('prepare:local-asr:small');
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')?.textContent).toContain('edgeAi.error.actionFailed');

            // Poll transition from transferring to idle stops polling cleanly
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: transferringSnap});
            clickTestId('edge-hub-refresh');
            await settle();
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: idleRemovableSnap});
            await vi.advanceTimersByTimeAsync(1200);
            await settle();
            const countAfterIdle = sendMessageMock.mock.calls.length;
            await vi.advanceTimersByTimeAsync(3600);
            await settle();
            expect(sendMessageMock.mock.calls.length).toBe(countAfterIdle);

            // Stale silent poll vs user cancel race: in-flight poll response is discarded after cancel bumps snapshotEpoch
            const singleTransferSnap = sampleSnapshot({
                items: [{
                    id: 'local-asr:small',
                    engine: 'local-asr',
                    modelId: 'small',
                    label: 'Whisper Small',
                    phase: 'downloading',
                    downloaded: false,
                    downloadedBytes: 25_000_000,
                    totalBytes: 250_000_000,
                    canPause: true,
                    canCancel: true,
                    canRemove: true,
                }],
            });
            const pausedSnap = sampleSnapshot({
                items: [{
                    id: 'local-asr:small',
                    engine: 'local-asr',
                    modelId: 'small',
                    label: 'Whisper Small',
                    phase: 'paused',
                    downloaded: false,
                    downloadedBytes: 25_000_000,
                    totalBytes: 250_000_000,
                    canPause: true,
                    canCancel: true,
                    canRemove: true,
                }],
            });
            const idleWithPauseSnap = sampleSnapshot({
                items: [{
                    id: 'local-asr:small',
                    engine: 'local-asr',
                    modelId: 'small',
                    label: 'Whisper Small',
                    phase: 'idle',
                    downloaded: false,
                    downloadedBytes: 0,
                    totalBytes: 250_000_000,
                    canPause: true,
                    canCancel: true,
                    canRemove: true,
                }, {
                    id: 'local-ocr:ocr',
                    engine: 'local-ocr',
                    modelId: 'ocr',
                    label: 'PaddleOCR v6',
                    phase: 'removing',
                    downloaded: true,
                    downloadedBytes: 31_000_000,
                    totalBytes: 31_000_000,
                    canPause: false,
                    canCancel: false,
                    canRemove: true,
                }],
            });
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: singleTransferSnap});
            clickTestId('edge-hub-refresh');
            await settle();
            let resolveStaleRacePoll!: (value: unknown) => void;
            sendMessageMock.mockImplementationOnce(() => new Promise(resolve => { resolveStaleRacePoll = resolve; }));
            await vi.advanceTimersByTimeAsync(1200);
            await settle();
            // User cancels while silent poll is in flight (also exercises pollInFlight guard when hasActiveTransfers changes)
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: idleWithPauseSnap});
            clickAction('cancel:local-asr:small');
            await settle();
            expect(root.querySelector('[data-model-row="local-asr:small"] [data-phase]')?.getAttribute('data-phase')).toBe('idle');
            // Stale poll settles with old downloading snapshot -> must be discarded!
            resolveStaleRacePoll({success: true, snapshot: singleTransferSnap});
            await settle();
            expect(root.querySelector('[data-model-row="local-asr:small"] [data-phase]')?.getAttribute('data-phase')).toBe('idle');
            // phase === 'removing' item is excluded from idleRemovableCount and has Remove button disabled
            expect(root.querySelector('[data-testid="edge-clear-idle"]')?.hasAttribute('disabled')).toBe(true);
            expect(root.querySelector('[data-action="remove:local-ocr:ocr"]')?.hasAttribute('disabled')).toBe(true);

            // Rapid Download (seq 1) -> Cancel -> Download (seq 2): stale seq 1 settlement must not disturb seq 2
            let resolveSeq1!: (value: unknown) => void;
            let resolveSeq2!: (value: unknown) => void;
            sendMessageMock.mockImplementationOnce(() => new Promise(resolve => { resolveSeq1 = resolve; }));
            clickAction('prepare:local-asr:small');
            await settle();
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: idleWithPauseSnap});
            clickAction('cancel:local-asr:small');
            await settle();
            // Cancel immediately cleared preparingIds -> prepare button is back immediately
            expect(root.querySelector('[data-action="prepare:local-asr:small"]')).not.toBeNull();
            sendMessageMock.mockImplementationOnce(() => new Promise(resolve => { resolveSeq2 = resolve; }));
            clickAction('prepare:local-asr:small');
            await settle();
            expect(root.querySelector('[data-model-row="local-asr:small"] [data-phase]')?.getAttribute('data-phase')).toBe('downloading');
            // Old seq 1 settles with failure -> completely ignored (seq 2 stays downloading, no error banner)
            resolveSeq1({success: false});
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')).toBeNull();
            expect(root.querySelector('[data-model-row="local-asr:small"] [data-phase]')?.getAttribute('data-phase')).toBe('downloading');
            resolveSeq2({success: true, snapshot: idleWithPauseSnap});
            await settle();

            // Download -> Pause: pause immediately removes from preparingIds, renders paused partial transfer stats, and suppresses aborted prepare error without cancelled text
            let rejectPausedPrepare!: (reason: unknown) => void;
            sendMessageMock.mockImplementationOnce(() => new Promise((_res, rej) => { rejectPausedPrepare = rej; }));
            clickAction('prepare:local-asr:small');
            await settle();
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: pausedSnap});
            clickAction('pause:local-asr:small');
            await settle();
            const pausedTile = root.querySelector('[data-model-row="local-asr:small"]')!;
            expect(pausedTile.querySelector('[data-phase]')?.getAttribute('data-phase')).toBe('paused');
            expect(pausedTile.querySelector('.edge-model-stats')?.textContent).toContain('23.8 MB / 238.4 MB');
            expect(pausedTile.querySelector('[role="progressbar"]')).toBeNull();
            rejectPausedPrepare(new Error('paused abort'));
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')).toBeNull();
            expect(root.querySelector('[data-testid="edge-hub-status"]')).toBeNull();

            // Pause & remove RPC failures still surface actionFailed
            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: singleTransferSnap});
            clickTestId('edge-hub-refresh');
            await settle();
            sendMessageMock.mockResolvedValueOnce({success: false});
            clickAction('pause:local-asr:small');
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')?.textContent).toContain('edgeAi.error.actionFailed');

            sendMessageMock.mockResolvedValueOnce({success: true, snapshot: idleRemovableSnap});
            clickTestId('edge-hub-refresh');
            await settle();
            sendMessageMock.mockResolvedValueOnce({success: false});
            clickAction('remove:local-ocr:ocr');
            await settle();
            expect(root.querySelector('[data-testid="edge-hub-error"]')?.textContent).toContain('edgeAi.error.actionFailed');

            // Mid-flight clear: Escape & 8s timer do not dismiss confirmingClear while clearing RPC is in flight
            clickTestId('edge-clear-idle');
            await settle();
            let resolveMidFlightClear!: (value: unknown) => void;
            sendMessageMock.mockImplementationOnce(() => new Promise(resolve => { resolveMidFlightClear = resolve; }));
            clickTestId('edge-clear-confirm');
            await settle();
            events.get(root.querySelector('.edge-clear-controls')!)?.onKeydown?.({key: 'Escape'});
            await vi.advanceTimersByTimeAsync(9000);
            await settle();
            expect(root.querySelector('[data-testid="edge-clear-confirm"]')).not.toBeNull();
            resolveMidFlightClear({success: true, removed: ['local-ocr:ocr'], skipped: [], snapshot: sampleSnapshot({items: []})});
            await settle();
            expect(root.querySelector('[data-testid="edge-clear-confirm"]')).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });
});
