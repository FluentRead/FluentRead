/**
 * @file src/core/edge-ai/types.ts
 * 文件职责：定义统一端侧 AI 资源中心跨层共享的纯领域类型、引擎标识、镜像测速结果、模型清单项、存储配额与消息常量契约。
 * 主要内容：声明 EdgeHardwareCapabilities、EdgeEngineId、EdgeMirrorId、EdgeMirrorProbeResult、EdgeModelPhase、EdgeModelInventoryItem、EdgeStorageQuota、EdgeResourceHubSnapshot、EdgeDownloadAction 与可信后台/离屏消息名常量，供 core、platform、services、app 与 settings UI 统一消费。
 * 模块边界：本文件属于 core 纯类型与静态常量层，零运行时外部依赖，不读取浏览器环境、不访问存储、不发起网络请求也不挂载界面。
 */

export type EdgeEngineId =
    | 'local-translation'
    | 'local-ocr'
    | 'local-tts'
    | 'local-asr'
    | 'information-highlight';

export const EDGE_ENGINE_IDS: readonly EdgeEngineId[] = [
    'local-translation',
    'local-ocr',
    'local-tts',
    'local-asr',
    'information-highlight',
] as const;

export type EdgeMirrorId = 'huggingface' | 'hf-mirror' | 'modelscope' | 'custom';

export type EdgeMirrorSourcePreference = 'auto' | 'mirror' | 'official';

export interface EdgeHardwareCapabilities {
    readonly webgpu: boolean;
    readonly webgpuF16: boolean;
    readonly wasmSimd: boolean;
    readonly wasmJspi: boolean;
    readonly wasmMemory64: boolean;
    readonly sharedArrayBuffer: boolean;
    readonly hardwareConcurrency: number;
    readonly deviceMemoryGb: number | null;
    readonly recommendedThreads: number;
    readonly browserTranslationApi: boolean;
    readonly probedAt: number;
}

export interface EdgeMirrorProbeResult {
    readonly id: EdgeMirrorId;
    readonly origin: string;
    readonly reachable: boolean;
    readonly latencyMs: number | null;
    readonly statusCode?: number;
    readonly probedAt: number;
    readonly error?: string;
}

export type EdgeModelPhase =
    | 'idle'
    | 'queued'
    | 'downloading'
    | 'verifying'
    | 'paused'
    | 'ready'
    | 'error'
    | 'removing';

export interface EdgeModelInventoryItem {
    readonly id: string;
    readonly engine: EdgeEngineId;
    readonly modelId: string;
    readonly label: string;
    readonly phase: EdgeModelPhase;
    readonly downloaded: boolean;
    readonly downloadedBytes: number;
    readonly totalBytes: number;
    readonly bytesPerSecond?: number;
    readonly canPause: boolean;
    readonly canCancel: boolean;
    readonly canRemove: boolean;
    readonly sharedCache?: boolean;
    readonly error?: string;
    readonly updatedAt?: number;
}

export interface EdgeStorageQuota {
    readonly quotaBytes: number | null;
    readonly usageBytes: number | null;
    readonly availableBytes: number | null;
    readonly edgeUsedBytes: number;
    readonly byEngine: Readonly<Record<EdgeEngineId, number>>;
    readonly ratio: number | null;
}

export interface EdgeResourceHubSnapshot {
    readonly generatedAt: number;
    readonly hardware: EdgeHardwareCapabilities;
    readonly storage: EdgeStorageQuota;
    readonly preference: EdgeMirrorSourcePreference;
    readonly customMirrorUrl: string;
    readonly mirrors: readonly EdgeMirrorProbeResult[];
    readonly items: readonly EdgeModelInventoryItem[];
}

export type EdgeDownloadAction = 'prepare' | 'pause' | 'cancel' | 'remove';

export interface EdgeDownloadActionPayload {
    readonly engine: EdgeEngineId;
    readonly modelId: string;
    readonly action: EdgeDownloadAction;
    readonly preference?: EdgeMirrorSourcePreference;
    readonly customMirrorUrl?: string;
}

export const EDGE_AI_HUB_SNAPSHOT_MESSAGE = 'fluentReadEdgeAiHubSnapshot' as const;
export const EDGE_AI_PROBE_MIRRORS_MESSAGE = 'fluentReadEdgeAiProbeMirrors' as const;
export const EDGE_AI_DOWNLOAD_ACTION_MESSAGE = 'fluentReadEdgeAiDownloadAction' as const;
export const EDGE_AI_CLEAR_ALL_MESSAGE = 'fluentReadEdgeAiClearAll' as const;
export const EDGE_AI_MIRROR_PREFERENCE_STORAGE_KEY = 'fluentReadEdgeAiMirrorPreference' as const;
