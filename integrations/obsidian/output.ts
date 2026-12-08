/**
 * @file integrations/obsidian/output.ts
 * 文件职责：定义 FluentRead Obsidian 插件的双语笔记命名规则与原生 PDF 双语 Markdown 渲染器。
 * 主要内容：保留原始 Vault 文件不可变，为 PDF 双语输出生成原生页码深链 [[paper.pdf#page=N]] 与可折叠的双语 Callout（原文默认折叠、译文默认展开），并完整转义原文与译文中的 Markdown 特殊语法。
 * 模块边界：纯字符串格式化模块，不接触 Obsidian Vault API、PDF 解析器或翻译网络。
 */
import type {DocumentSegment} from '../../src/features/document-translation/core/document';

export interface RenderBilingualPdfNoteOptions {
    readonly collapseSource?: boolean;
    readonly collapseTranslation?: boolean;
    readonly includePageDeepLinks?: boolean;
}

export function bilingualNoteName(fileName: string): string {
    return fileName.toLowerCase().endsWith('.pdf')
        ? `${fileName}.bilingual.md`
        : `${fileName.replace(/\.(?:md|markdown)$/iu, '')}.bilingual.md`;
}

/** 构造 Obsidian 原生 PDF 原页深链 `[[path/to/paper.pdf#page=N]]`。 */
export function buildObsidianPdfPageLink(sourcePath: string, pageNumber: number): string {
    const safePage = Math.max(1, Math.floor(pageNumber));
    return `[[${sourcePath}#page=${safePage}]]`;
}

function escapeMarkdownText(value: string): string {
    return value.replace(/([\\`*_{}\[\]()#+.!>|~])/gu, '\\$1').replace(/\r?\n/gu, '\n> ');
}

export function renderBilingualPdfNote(
    sourcePath: string,
    segments: readonly DocumentSegment[],
    translations: readonly string[],
    options: RenderBilingualPdfNoteOptions = {},
): string {
    const collapseSource = options.collapseSource ?? true;
    const collapseTranslation = options.collapseTranslation ?? false;
    const includePageDeepLinks = options.includePageDeepLinks ?? true;
    const sourceFold = collapseSource ? '-' : '+';
    const translationFold = collapseTranslation ? '-' : '+';

    const pages = new Map<number, string[]>();
    let currentPage = 1;
    for (const segment of segments) {
        const page = Number(segment.contextLabel?.match(/\d+/u)?.[0] ?? 0);
        // 只有每页第一个片段带 contextLabel，后续片段沿用上一个页码。
        if (page) currentPage = page;
        const rows = pages.get(currentPage) ?? [];
        const pageDeepLink = includePageDeepLinks ? ` · ${buildObsidianPdfPageLink(sourcePath, currentPage)}` : '';
        rows.push(
            `> [!quote]${sourceFold} 原文${pageDeepLink}\n> ${escapeMarkdownText(segment.source)}\n\n`
            + `> [!note]${translationFold} 译文\n> ${escapeMarkdownText(translations[segment.id] ?? segment.source)}`,
        );
        pages.set(currentPage, rows);
    }
    const title = sourcePath.split('/').at(-1) || sourcePath;
    const sections = [...pages].map(([page, rows]) => {
        const headingSuffix = includePageDeepLinks ? ` · ${buildObsidianPdfPageLink(sourcePath, page)}` : '';
        return `## 第 ${page} 页${headingSuffix}\n\n${rows.join('\n\n')}`;
    });
    return `# ${escapeMarkdownText(title)} · 双语翻译\n\n原 PDF：[[${sourcePath}]]\n\n${sections.join('\n\n')}\n`;
}
