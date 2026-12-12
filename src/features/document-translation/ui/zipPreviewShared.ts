/**
 * @file src/features/document-translation/ui/zipPreviewShared.ts
 * 文件职责：为文档富文本预览层的只读 ZIP 归档资源加载提供共用的大小写无关条目查找辅助。
 * 主要内容：导出 findZipEntry，先按精确路径查找 JSZip 条目，未命中时回退至小写路径匹配。
 * 模块边界：仅操作已加载的只读 JSZip 实例，不修改归档、不创建 Blob URL 也不接触 DOM。
 */
import type JSZip from 'jszip';

export function findZipEntry(zip: JSZip, targetPath: string): JSZip.JSZipObject | null {
    const direct = zip.file(targetPath);
    if (direct) return direct;
    const lowered = targetPath.toLowerCase();
    for (const key of Object.keys(zip.files)) {
        if (key.toLowerCase() === lowered) return zip.files[key];
    }
    return null;
}
