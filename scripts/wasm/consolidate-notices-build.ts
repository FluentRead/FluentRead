/**
 * @file scripts/wasm/consolidate-notices-build.ts
 * 文件职责：在扩展打包收尾阶段将 `third-party-notices/` 下数十个零散许可文件无损合并为单一 `THIRD-PARTY-NOTICES.txt`，并针对最小化 CPU ORT WASM 精确过滤未编译的 GPU/桌面/移动端后端声明，消除重复文本与多余 ZIP 目录项开销。
 * 主要内容：
 * - 按文件名稳定排序逐字拼接全部随扩展发布的第三方声明；
 * - 对 `manga-onnxruntime-ThirdPartyNotices.txt` 按上游 `_____` 分隔节精确保留最小化 CPU ORT WASM 实际编译纳入的组件声明（ONNX、protobuf、abseil、Eigen、flatbuffers、GSL、LLVM、date、Boost、nlohmann/json、SafeInt、MurmurHash3、zlib、emsdk），剔除未编译的 CUDA/DirectML/TensorRT/ROCm/CoreML/Dawn/XNNPACK/Python/Android/Win32/MPI/SQLite 等无关后端声明；
 * - 跳过已外置按需下载且未随扩展分发的资产声明（PDF.js 标准字体/CMaps/阅读字体与已移除的 `@ai-sdk`），仓库 `public/third-party-notices/` 源文件保持原样不动。
 * 模块边界：纯构建期磁盘后处理工具，仅操作指定输出目录的 `third-party-notices/` 子目录，不修改源码或仓库声明文件，不删除任何随包分发依赖的版权与授权正文。
 */
import fs from 'node:fs';
import {join} from 'node:path';

export const CONSOLIDATED_NOTICES_FILENAME = 'THIRD-PARTY-NOTICES.txt';
export const ORT_THIRD_PARTY_NOTICES_FILENAME = 'manga-onnxruntime-ThirdPartyNotices.txt';

/** 对应资源已外置按需下载或已从扩展产物彻底移除的声明文件（源码 `public/third-party-notices/` 仍完整保留）。 */
export const DEFAULT_UNSHIPPED_EXTENSION_NOTICES: readonly string[] = [
    'ai-sdk-adapters-Apache-2.0.txt',
    'pdfjs-cmaps-Apache-2.0.txt',
    'pdfjs-foxit-BSD.txt',
    'pdfjs-liberation-OFL.txt',
    'pdf-reading-font-NOTICE.md',
    'pdf-reading-font-NotoSans-OFL.txt',
    'pdf-reading-font-NotoSansMath-OFL.txt',
    'pdf-reading-font-OFL.txt',
    'pdf-reading-font-PROVENANCE.json',
];

/** 最小化 CPU ORT WASM（`--build_wasm --disable-webgpu`）实际编译纳入的上游组件声明匹配表。 */
const MINIMAL_CPU_ORT_KEEP_PATTERNS: readonly RegExp[] = [
    /^THIRD PARTY SOFTWARE NOTICES/iu,
    /^protocolbuffers\/protobuf\b/iu,
    /^madler\/zlib\b/iu,
    /^onnx\n/iu,
    /^Eigen\b/iu,
    /^Microsoft GSL\b/iu,
    /^The LLVM Compiler Infrastructure\b/iu,
    /^HowardHinnant\/date\b/iu,
    /^Boost\b/iu,
    /^google\/flatbuffers\b/iu,
    /^abseil-cpp\b/iu,
    /^nlohmann\/json\b/iu,
    /^dcleblanc\/SafeInt\b/iu,
    /^MurmurHash3\b/iu,
    /^emsdk\b/iu,
];

/**
 * 过滤全量 ORT `ThirdPartyNotices.txt`，仅保留最小化 CPU WASM 产物实际编译纳入的组件完整授权正文；
 * 若文件格式不匹配预期分段结构则原样返回以防误删。
 */
export function filterMinimalCpuOrtNotices(rawContent: string): string {
    const normalized = rawContent.replace(/\r\n/gu, '\n');
    const blocks = normalized.split(/\n_{4,}\n/gu);
    if (blocks.length < 10) return rawContent.trim();

    const kept = blocks.filter((block) => {
        const trimmed = block.trim();
        return MINIMAL_CPU_ORT_KEEP_PATTERNS.some((pattern) => pattern.test(trimmed));
    });
    if (kept.length < 5) return rawContent.trim();
    return kept.map((block) => block.trim()).join('\n\n_____\n\n');
}

export interface ConsolidateNoticesOptions {
    readonly omitUnshippedNotices?: readonly string[];
    readonly filterOrtNotices?: boolean;
}

export interface ConsolidateNoticesResult {
    readonly mergedCount: number;
    readonly omittedCount: number;
    readonly outputPath: string;
    readonly totalBytes: number;
}

export type PublicAssetNoticeEntry =
    | {absoluteSrc: string; relativeDest: string}
    | {relativeDest: string; contents: string};

const PUBLIC_NOTICE_PREFIX = 'third-party-notices/';

/**
 * 在 WXT `build:publicAssets` 阶段直接就地合并 `third-party-notices/*` 资源为单一 `THIRD-PARTY-NOTICES.txt`，
 * 避免先写出数十个独立文件再在 `build:done` 删除而触发 WXT 产物统计 `ENOENT` 告警。
 */
export function consolidatePublicAssetNotices(
    files: PublicAssetNoticeEntry[],
    options: ConsolidateNoticesOptions = {},
): ConsolidateNoticesResult {
    const outputRelDest = `${PUBLIC_NOTICE_PREFIX}${CONSOLIDATED_NOTICES_FILENAME}`;
    const omitSet = new Set(options.omitUnshippedNotices ?? DEFAULT_UNSHIPPED_EXTENSION_NOTICES);
    const shouldFilterOrt = options.filterOrtNotices ?? false;

    const noticeEntries = new Map<string, PublicAssetNoticeEntry>();
    for (let index = files.length - 1; index >= 0; index -= 1) {
        const entry = files[index]!;
        const normalized = entry.relativeDest.replace(/\\/gu, '/').replace(/^\/+/u, '');
        if (!normalized.startsWith(PUBLIC_NOTICE_PREFIX)) continue;
        const name = normalized.slice(PUBLIC_NOTICE_PREFIX.length);
        if (!name || name.includes('/')) continue;
        files.splice(index, 1);
        if (name === CONSOLIDATED_NOTICES_FILENAME) continue;
        // 与磁盘写出语义保持一致：后加入列表的同名资源覆盖先前项。
        if (!noticeEntries.has(name)) {
            noticeEntries.set(name, entry);
        }
    }

    if (noticeEntries.size === 0) {
        return {mergedCount: 0, omittedCount: 0, outputPath: outputRelDest, totalBytes: 0};
    }

    const sections: string[] = [];
    let omittedCount = 0;
    for (const name of [...noticeEntries.keys()].sort()) {
        if (omitSet.has(name)) {
            omittedCount += 1;
            continue;
        }
        const entry = noticeEntries.get(name)!;
        const raw = 'contents' in entry ? entry.contents : fs.readFileSync(entry.absoluteSrc, 'utf8');
        const content = shouldFilterOrt && name === ORT_THIRD_PARTY_NOTICES_FILENAME
            ? filterMinimalCpuOrtNotices(raw)
            : raw.trim();
        sections.push(`=== ${name} ===\n${content}\n`);
    }

    const combined = `${sections.join('\n')}`;
    if (sections.length > 0) {
        files.push({relativeDest: outputRelDest, contents: combined});
    }
    return {
        mergedCount: sections.length,
        omittedCount,
        outputPath: outputRelDest,
        totalBytes: Buffer.byteLength(combined, 'utf8'),
    };
}

/**
 * 将 `<outputDir>/third-party-notices/` 中的全部声明文件无损合并为单个 `THIRD-PARTY-NOTICES.txt`
 * 并清理原零散副本（保留 100% 随包分发依赖的完整授权正文）。
 */
export function consolidateThirdPartyNotices(
    outputDir: string,
    options: ConsolidateNoticesOptions = {},
): ConsolidateNoticesResult {
    const noticesDir = join(outputDir, 'third-party-notices');
    const outputPath = join(noticesDir, CONSOLIDATED_NOTICES_FILENAME);
    if (!fs.existsSync(noticesDir)) {
        return {mergedCount: 0, omittedCount: 0, outputPath, totalBytes: 0};
    }

    const omitSet = new Set(options.omitUnshippedNotices ?? DEFAULT_UNSHIPPED_EXTENSION_NOTICES);
    const shouldFilterOrt = options.filterOrtNotices ?? false;
    const entries = fs.readdirSync(noticesDir, {withFileTypes: true})
        .filter((entry) => entry.isFile() && entry.name !== CONSOLIDATED_NOTICES_FILENAME)
        .map((entry) => entry.name)
        .sort();

    if (entries.length === 0) {
        const existingBytes = fs.existsSync(outputPath) ? fs.statSync(outputPath).size : 0;
        return {mergedCount: 0, omittedCount: 0, outputPath, totalBytes: existingBytes};
    }

    const sections: string[] = [];
    let omittedCount = 0;
    for (const name of entries) {
        const filePath = join(noticesDir, name);
        if (omitSet.has(name)) {
            omittedCount += 1;
        } else {
            const raw = fs.readFileSync(filePath, 'utf8');
            const content = shouldFilterOrt && name === ORT_THIRD_PARTY_NOTICES_FILENAME
                ? filterMinimalCpuOrtNotices(raw)
                : raw.trim();
            sections.push(`=== ${name} ===\n${content}\n`);
        }
        fs.rmSync(filePath, {force: true});
    }

    const combined = `${sections.join('\n')}`;
    fs.writeFileSync(outputPath, combined, 'utf8');
    return {
        mergedCount: sections.length,
        omittedCount,
        outputPath,
        totalBytes: Buffer.byteLength(combined, 'utf8'),
    };
}
