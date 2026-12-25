/**
 * @file src/features/vocabulary/materialProtocol.ts
 * 文件职责：定义文章、文档与视频学习材料的本地消息合同。
 * 主要内容：材料来源身份、原文定位、学习引用、主题和可序列化请求响应；正文与来源仅进入本地材料库。
 * 模块边界：不访问浏览器、数据库或同步配置；采集器与界面通过 typed client 访问后台权威仓库。
 */
import type {
    MaterialBackup,
    MaterialCaptureInput,
    MaterialKind,
    MaterialLocator,
    MaterialRecord,
    MaterialReference,
    MaterialSource,
} from '@/src/core/learning/materialTypes';
export type {
    MaterialBackup,
    MaterialCaptureInput,
    MaterialKind,
    MaterialLocator,
    MaterialRecord,
    MaterialReference,
    MaterialSource,
};

export const MATERIAL_MESSAGE = 'fluentReadMaterials' as const;
export const MATERIAL_CHANGED_MESSAGE = 'fluentReadMaterialsChanged' as const;
/** 较小文件沿用直接 JSON.parse 恢复；这不是分片恢复的总量上限。 */
export const MATERIAL_INLINE_BACKUP_MAX_BYTES = 20 * 1024 * 1024;
/** 大备份暂存的当前默认预算；设备动态预算若启用，须同步更新读取端的准入方式。 */
export const MATERIAL_IMPORT_FRAME_BYTES = 128 * 1024;
export const MATERIAL_IMPORT_MAX_RECORD_BYTES = 128 * 1024 * 1024;
export const MATERIAL_IMPORT_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const MATERIAL_IMPORT_MAX_FRAMES = 20_000;
export interface MaterialPatch {title?: string; topics?: string[]; source?: MaterialSource; locator?: MaterialLocator}
export interface MaterialListOptions {archived?: boolean; topic?: string; search?: string}
export type MaterialErrorCode = 'invalid-input' | 'not-found' | 'privacy-disabled' | 'stale-operation' | 'limit-exceeded' | 'storage-error';
export type MaterialResponse<T = unknown> = {success: true; data: T} | {success: false; error: {code: MaterialErrorCode; message: string}};
export interface MaterialOperationGuard {generation: number; capturedAt: number}
export interface MaterialImportResult {inserted: number; updated: number; skipped: number}
/** 设置页写入成功后只传递 ID；未知结果必须重新读取，不能盲目重放写入。 */
export interface MaterialWorkspaceWriteReceipt {id: string}
export type MaterialRequest =
    | {type: typeof MATERIAL_MESSAGE; action: 'list'; options?: MaterialListOptions}
    | {type: typeof MATERIAL_MESSAGE; action: 'generation'}
    | {type: typeof MATERIAL_MESSAGE; action: 'get' | 'resolve'; id: string}
    | {type: typeof MATERIAL_MESSAGE; action: 'removeReference'; id: string; kind: MaterialReference['kind']; referenceId: string}
    | {type: typeof MATERIAL_MESSAGE; action: 'capture'; input: MaterialCaptureInput}
    | {type: typeof MATERIAL_MESSAGE; action: 'update'; id: string; patch: MaterialPatch}
    | {type: typeof MATERIAL_MESSAGE; action: 'archive' | 'restore'; id: string}
    | {type: typeof MATERIAL_MESSAGE; action: 'clear' | 'exportData'}
    | {type: typeof MATERIAL_MESSAGE; action: 'importData'; data: unknown; guard?: MaterialOperationGuard}
    | {type: typeof MATERIAL_MESSAGE; action: 'workspaceCapture'; input: MaterialCaptureInput}
    | {type: typeof MATERIAL_MESSAGE; action: 'workspaceUpdate'; id: string; patch: MaterialPatch}
    | {type: typeof MATERIAL_MESSAGE; action: 'workspaceRemoveReference'; id: string; kind: MaterialReference['kind']; referenceId: string}
    | {type: typeof MATERIAL_MESSAGE; action: 'workspaceArchive' | 'workspaceRestore'; id: string};
