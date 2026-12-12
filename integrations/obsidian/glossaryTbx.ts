/**
 * @file integrations/obsidian/glossaryTbx.ts
 * 文件职责：为 Obsidian 桌面插件提供标准 TBX/CSV/TSV/JSON 术语库导入导出以及译前占位保护与译后术语兜底应用闭环。
 * 主要内容：复用 FluentRead 核心 glossary 领域解析/序列化与 protectGlossaryText 保护机制，实现文件格式探测、术语导入导出、译前分段术语占位替换、译后校验还原与占位受损时的安全兜底替换。
 * 模块边界：位于 integrations/obsidian 插件适配层，不直接读写 Obsidian Vault 文件系统或发起网络翻译请求。
 */

import {
    exportGlossary,
    parseGlossaryImport,
    protectGlossaryText,
    resolveGlossaryEntries,
    type GlossaryImportFormat,
    type GlossaryImportPreview,
    type GlossaryLibrary,
    type GlossaryProtectedMatch,
    type GlossaryProtectionEntry,
} from '../../src/core/glossary';
import type {DocumentSegment} from '../../src/features/document-translation/core/document';

export interface ObsidianGlossaryPrepareOptions {
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
}

export interface PreparedObsidianGlossaryBatch {
    readonly segments: DocumentSegment[];
    readonly matchedCount: number;
    restore(translations: readonly string[]): string[];
}

const ASCII_WORD_RE = /[A-Za-z0-9_]/u;

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function isAsciiTerm(value: string): boolean {
    return /^[\x20-\x7E]+$/u.test(value) && ASCII_WORD_RE.test(value);
}

/** 按文件名扩展名探测 Obsidian 支持的术语库格式。 */
export function detectObsidianGlossaryFormat(fileName: string): GlossaryImportFormat | null {
    const lower = fileName.trim().toLowerCase();
    if (lower.endsWith('.tbx') || lower.endsWith('.xml')) return 'tbx';
    if (lower.endsWith('.csv')) return 'csv';
    if (lower.endsWith('.tsv')) return 'tsv';
    if (lower.endsWith('.json')) return 'json';
    return null;
}

/** 解析 TBX、CSV、TSV 或 JSON 术语内容，支持直接指定格式或按文件名自动识别。 */
export function importObsidianGlossary(
    content: string,
    formatOrFileName: GlossaryImportFormat | string,
): GlossaryImportPreview {
    const direct = formatOrFileName === 'tbx' || formatOrFileName === 'csv' || formatOrFileName === 'tsv' || formatOrFileName === 'json'
        ? formatOrFileName
        : detectObsidianGlossaryFormat(formatOrFileName);
    const format: GlossaryImportFormat = direct ?? (content.trimStart().startsWith('<') ? 'tbx' : 'csv');
    return parseGlossaryImport(content, format);
}

/** 将术语库导出为标准 TBX（默认）或其他受支持格式。 */
export function exportObsidianGlossary(library: GlossaryLibrary, format: GlossaryImportFormat = 'tbx'): string {
    return exportGlossary(library, format);
}

/**
 * 译后术语兜底：当上游机器翻译丢失或破坏占位符时，对仍残留原文术语的译文按长词优先执行边界安全替换。
 */
export function applyObsidianGlossaryPostPass(
    source: string,
    translated: string,
    entries: readonly GlossaryProtectionEntry[],
): string {
    let result = translated;
    const ordered = [...entries].sort((left, right) => right.source.length - left.source.length);
    for (const entry of ordered) {
        if (!entry.target || entry.target === entry.source) continue;
        const sourceCheck = entry.caseSensitive ? source : source.toLowerCase();
        const termCheck = entry.caseSensitive ? entry.source : entry.source.toLowerCase();
        if (!sourceCheck.includes(termCheck)) continue;
        const flags = entry.caseSensitive ? 'gu' : 'giu';
        const escaped = escapeRegExp(entry.source);
        const pattern = isAsciiTerm(entry.source)
            ? new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, flags)
            : new RegExp(escaped, flags);
        result = result.replace(pattern, entry.target);
    }
    return result;
}

/**
 * 译前保护与译后还原闭环：
 * 1. 按源/目标语言过滤启用中的术语库并生成占位符分段；
 * 2. 译文返回后先严格校验占位符并还原；若占位符被上游改写或遗漏，回退到局部替换加译后术语兜底，确保绝不泄漏内部占位符。
 */
export function prepareObsidianGlossarySegments(
    segments: readonly DocumentSegment[],
    libraries: readonly GlossaryLibrary[],
    options: ObsidianGlossaryPrepareOptions,
): PreparedObsidianGlossaryBatch {
    const {terms: entries} = resolveGlossaryEntries(libraries, {
        text: segments.map((segment) => segment.source),
        sourceLanguage: options.sourceLanguage,
        targetLanguage: options.targetLanguage,
    });
    if (entries.length === 0) {
        return {
            segments: segments.map((segment) => ({...segment})),
            matchedCount: 0,
            restore: (translations) => [...translations],
        };
    }

    let matchedCount = 0;
    const plans = segments.map((segment) => {
        const matches: GlossaryProtectedMatch[] = [];
        const protectedPlan = protectGlossaryText(
            segment.source,
            entries,
            String(segment.id),
            [],
            (match) => matches.push(match),
        );
        matchedCount += matches.length;
        return {segment, protectedPlan, matches};
    });

    return {
        segments: plans.map(({segment, protectedPlan}) => (
            protectedPlan.tokens.length > 0
                ? {...segment, source: protectedPlan.text}
                : {...segment}
        )),
        matchedCount,
        restore(translations: readonly string[]): string[] {
            return plans.map(({segment, protectedPlan, matches}, index) => {
                const translated = translations[index] ?? segment.source;
                if (protectedPlan.tokens.length === 0) return translated;
                try {
                    return protectedPlan.restore(translated);
                } catch {
                    let recovered = translated;
                    for (const match of matches) {
                        recovered = recovered.replaceAll(match.token, match.value);
                    }
                    return applyObsidianGlossaryPostPass(segment.source, recovered, entries);
                }
            });
        },
    };
}
