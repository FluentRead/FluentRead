/**
 * @file src/features/vocabulary/domain/exporters.ts
 * 文件职责：提供纯函数实现的 Anki 增强/挖空 TSV、Obsidian Markdown 知识卡片束与 Zotero（CSL-JSON/BibTeX/Markdown 笔记）导出器。
 * 主要内容：支持标准与 Cloze 挖空 Anki 导出（含音标、词性、到期筛选与默认脱敏）、带 YAML frontmatter、callout 块与 [[wikilink]] 交叉引用的 Obsidian 导出，以及关联材料与词条的标准 Zotero 文献和笔记导出；所有导出器默认 includePrivateContext 为 false，防止无意泄露浏览隐私。
 * 模块边界：纯领域格式化模块，不接触浏览器 API、DOM、IndexedDB、文件系统或 integrations/ 目录，只消费词条与材料数据结构并输出确定性文本。
 */
import {
    buildAnkiTsv,
    vocabularyReviewCloze,
    type VocabularyEntry,
} from '../learningModel';
import {vocabularySourceLink} from '../source';
import type {MaterialRecord} from '../materialProtocol';

export interface EnhancedAnkiExportOptions {
    mode?: 'standard' | 'cloze';
    includePrivateContext?: boolean;
    dueOnly?: boolean;
    now?: number;
    entryIds?: ReadonlySet<string>;
    targetLanguage?: string;
}

export interface ObsidianExportOptions {
    includePrivateContext?: boolean;
    dueOnly?: boolean;
    now?: number;
    entryIds?: ReadonlySet<string>;
    targetLanguage?: string;
}

export interface ObsidianMarkdownNote {
    id: string;
    title: string;
    fileName: string;
    content: string;
}

export interface ObsidianMarkdownBundle {
    markdown: string;
    notes: ObsidianMarkdownNote[];
    count: number;
}

export type ZoteroExportFormat = 'csl-json' | 'bibtex' | 'markdown-notes';

export interface ZoteroExportOptions {
    includePrivateContext?: boolean;
    now?: number;
}

function selectEntries(
    entries: readonly VocabularyEntry[],
    options: {dueOnly?: boolean; now?: number; entryIds?: ReadonlySet<string>},
): VocabularyEntry[] {
    const now = options.now ?? Date.now();
    return entries.filter(entry => {
        if (options.entryIds && !options.entryIds.has(entry.id)) return false;
        if (options.dueOnly) return entry.nextReviewAt !== null && entry.nextReviewAt <= now;
        return true;
    });
}

function primaryTranslation(entry: VocabularyEntry, preferredLanguage?: string): string {
    if (preferredLanguage && entry.translations[preferredLanguage]?.text) {
        return entry.translations[preferredLanguage]!.text;
    }
    let latestText = '';
    let latestUpdatedAt = -Infinity;
    let hasLatest = false;
    for (const key in entry.translations) {
        const item = entry.translations[key];
        if (!hasLatest || item.updatedAt > latestUpdatedAt) {
            latestUpdatedAt = item.updatedAt;
            latestText = item.text;
            hasLatest = true;
        }
    }
    return latestText;
}

function formatSourceSummary(entry: VocabularyEntry): string {
    const context = entry.contexts.at(-1);
    if (!context) return '';
    if (context.document) {
        const parts = [
            context.pageTitle || 'Document',
            ...(context.document.page ? [`p.${context.document.page}`] : []),
            ...(context.document.section ? [context.document.section] : []),
        ];
        return parts.join(' · ');
    }
    const link = vocabularySourceLink(context);
    if (link.href) return link.href;
    if (link.timeLabel) return `${context.pageTitle || 'Video'} · ${link.timeLabel}`;
    return context.pageTitle || '';
}

function sanitizeTagToken(value: string): string {
    return value.replace(/[^a-zA-Z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'unknown';
}

function escapeYamlString(value: string): string {
    return JSON.stringify(value.replace(/[\r\n]+/gu, ' ').trim());
}

function sanitizeWikilinkTarget(value: string): string {
    return value.replace(/[[\]#|^\\/\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, 120) || 'Untitled';
}

const WINDOWS_RESERVED_SLUGS = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

const BIBTEX_ESCAPE_MAP: Record<string, string> = {
    '\\': '\\textbackslash{}',
    '{': '\\{',
    '}': '\\}',
    '%': '\\%',
    '$': '\\$',
    '&': '\\&',
    '_': '\\_',
    '#': '\\#',
    '~': '\\textasciitilde{}',
    '^': '\\textasciicircum{}',
};

function sanitizeFileSlug(value: string, fallback: string): string {
    const cleaned = value
        .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, ' ')
        .replace(/\s+/gu, '-')
        .replace(/^[.-]+|[.-]+$/gu, '')
        .slice(0, 80)
        .replace(/^[.-]+|[.-]+$/gu, '');
    const slug = cleaned || fallback;
    return WINDOWS_RESERVED_SLUGS.test(slug) ? `${slug}-note` : slug;
}

function allocateUniqueFileName(slug: string, usedLower: Set<string>, nextSuffixBySlug: Map<string, number>): string {
    const lowerSlug = slug.toLowerCase();
    const baseLower = `${lowerSlug}.md`;
    if (!usedLower.has(baseLower)) {
        usedLower.add(baseLower);
        return `${slug}.md`;
    }
    let suffix = nextSuffixBySlug.get(lowerSlug) ?? 2;
    while (usedLower.has(`${lowerSlug}-${suffix}.md`)) {
        suffix += 1;
    }
    usedLower.add(`${lowerSlug}-${suffix}.md`);
    nextSuffixBySlug.set(lowerSlug, suffix + 1);
    return `${slug}-${suffix}.md`;
}

function escapeMarkdownText(value: string): string {
    return value.replace(/</gu, '&lt;').replace(/>/gu, '&gt;');
}

function escapeMarkdownInline(value: string): string {
    return escapeMarkdownText(value).replace(/[\r\n]+/gu, ' ').replace(/`/gu, '\\`').trim();
}

function sanitizeClozeTerm(term: string): string {
    return term.replace(/::/gu, ': :').replace(/\}\}/gu, '} }');
}

function sanitizeAnkiFirstCell(value: string): string {
    const cleaned = value.replace(/[\t\r\n]+/gu, ' ').trim();
    return cleaned.startsWith('#') ? `"${cleaned.replace(/"/gu, '""')}"` : cleaned;
}

function safeTimestamp(value: number | null | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function formatIsoDate(timestamp: number | null | undefined): string {
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return '';
    return new Date(timestamp).toISOString();
}

function formatCalloutLines(text: string): string {
    return escapeMarkdownText(text).split(/\r?\n/u).map(line => `> ${line}`).join('\n');
}

/** 构造增强型 Anki TSV，支持标准与 Cloze 挖空模式、音标/词性列、到期子集筛选及默认隐私脱敏。 */
export function buildEnhancedAnkiTsv(
    entries: readonly VocabularyEntry[],
    options: EnhancedAnkiExportOptions = {},
): string {
    const mode = options.mode ?? 'standard';
    const includePrivateContext = options.includePrivateContext === true;
    const filtered = selectEntries(entries, options);

    if (mode === 'cloze') {
        const rows = filtered.map(entry => {
            const clozeSentence = includePrivateContext ? vocabularyReviewCloze(entry) : '';
            const safeTerm = sanitizeClozeTerm(entry.term);
            const clozeText = clozeSentence
                ? clozeSentence.replaceAll('____', () => `{{c1::${safeTerm}}}`)
                : `{{c1::${safeTerm}}}`;
            const meaning = primaryTranslation(entry, options.targetLanguage);
            const extra = [meaning, entry.note?.trim() || ''].filter(Boolean).join(' — ');
            const source = includePrivateContext ? formatSourceSummary(entry) : '';
            const tags = [
                'fluentread',
                'cloze',
                sanitizeTagToken(entry.status),
                `lang-${sanitizeTagToken(entry.sourceLanguage)}`,
                `mastery-${entry.masteryLevel}`,
            ].join(' ');
            return [sanitizeAnkiFirstCell(clozeText), extra, entry.phonetic, entry.partOfSpeech, source, tags];
        });
        return buildAnkiTsv(['Text', 'Extra', 'Phonetic', 'PartOfSpeech', 'Source', 'Tags'], rows);
    }

    const rows = filtered.map(entry => {
        const context = includePrivateContext ? entry.contexts.at(-1) : undefined;
        const meaning = primaryTranslation(entry, options.targetLanguage);
        const source = includePrivateContext ? formatSourceSummary(entry) : '';
        const tags = [
            'fluentread',
            sanitizeTagToken(entry.status),
            `lang-${sanitizeTagToken(entry.sourceLanguage)}`,
            `mastery-${entry.masteryLevel}`,
        ].join(' ');
        return [
            sanitizeAnkiFirstCell(entry.term),
            entry.phonetic,
            entry.partOfSpeech,
            meaning,
            entry.note || '',
            context?.text || '',
            source,
            tags,
        ];
    });
    return buildAnkiTsv(
        ['Term', 'Phonetic', 'PartOfSpeech', 'Meaning', 'Explanation', 'Context', 'Source', 'Tags'],
        rows,
    );
}

/** 构造 Obsidian 兼容的 Markdown 笔记束，含 YAML frontmatter、callout 块、挖空与 [[wikilink]] 互链。 */
export function buildObsidianMarkdownBundle(
    entries: readonly VocabularyEntry[],
    materials: readonly MaterialRecord[] = [],
    options: ObsidianExportOptions = {},
): ObsidianMarkdownBundle {
    const includePrivateContext = options.includePrivateContext === true;
    const filtered = selectEntries(entries, options);

    const materialsByVocabId = new Map<string, MaterialRecord[]>();
    const materialWikilinkById = new Map<string, string>();
    const materialVocabRefIds = new Map<string, string[]>();
    for (const material of materials) {
        materialWikilinkById.set(material.id, `[[${sanitizeWikilinkTarget(material.title)}]]`);
        const seenVocabIds = new Set<string>();
        const vocabIds: string[] = [];
        for (const ref of material.references) {
            if (ref.kind !== 'vocabulary' || seenVocabIds.has(ref.id)) continue;
            seenVocabIds.add(ref.id);
            vocabIds.push(ref.id);
            let list = materialsByVocabId.get(ref.id);
            if (!list) {
                list = [];
                materialsByVocabId.set(ref.id, list);
            }
            list.push(material);
        }
        materialVocabRefIds.set(material.id, vocabIds);
    }

    const entryTitleById = new Map<string, string>();
    const entryWikilinkById = new Map<string, string>();
    for (const entry of filtered) {
        const title = sanitizeWikilinkTarget(entry.term);
        entryTitleById.set(entry.id, title);
        entryWikilinkById.set(entry.id, `[[${title}]]`);
    }
    const usedFileNames = new Set<string>();
    const nextFileSuffixBySlug = new Map<string, number>();
    const notes: ObsidianMarkdownNote[] = filtered.map((entry, index) => {
        const title = entryTitleById.get(entry.id)!;
        const linkedMaterials = materialsByVocabId.get(entry.id) ?? [];
        const latestContext = includePrivateContext ? entry.contexts.at(-1) : undefined;
        const sourceLinkTitle = includePrivateContext
            ? linkedMaterials[0]?.title || latestContext?.pageTitle || ''
            : '';
        const nextReviewIso = formatIsoDate(entry.nextReviewAt);
        const tags = [
            'fluentread',
            `vocabulary/${sanitizeTagToken(entry.status)}`,
            `lang/${sanitizeTagToken(entry.sourceLanguage)}`,
        ];
        const frontmatterLines = [
            '---',
            'tags:',
            ...tags.map(tag => `  - ${tag}`),
            `language: ${escapeYamlString(entry.sourceLanguage)}`,
            `mastery: ${entry.masteryLevel}`,
            `status: ${escapeYamlString(entry.status)}`,
            ...(nextReviewIso ? [`next_review: ${escapeYamlString(nextReviewIso)}`] : []),
            ...(sourceLinkTitle ? [`source: ${escapeYamlString(`[[${sanitizeWikilinkTarget(sourceLinkTitle)}]]`)}`] : []),
            '---',
        ];

        const sections: string[] = [frontmatterLines.join('\n'), `# ${escapeMarkdownInline(entry.term)}`];
        const metaParts = [
            ...(entry.phonetic ? [`\`${escapeMarkdownInline(entry.phonetic)}\``] : []),
            ...(entry.partOfSpeech ? [`*${escapeMarkdownInline(entry.partOfSpeech)}*`] : []),
        ];
        if (metaParts.length) sections.push(metaParts.join(' · '));

        const meaning = primaryTranslation(entry, options.targetLanguage);
        if (meaning) sections.push(`## Meaning\n\n${escapeMarkdownText(meaning)}`);

        if (includePrivateContext && latestContext?.text) {
            const sourceSummary = formatSourceSummary(entry);
            const quoteBody = sourceSummary ? `${latestContext.text}\n— ${sourceSummary}` : latestContext.text;
            sections.push(`> [!quote] Context\n${formatCalloutLines(quoteBody)}`);
            const cloze = vocabularyReviewCloze(entry);
            if (cloze) {
                sections.push(`> [!tip] Cloze\n${formatCalloutLines(cloze)}`);
            }
        }

        if (entry.note?.trim()) {
            sections.push(`## Explanation\n\n${escapeMarkdownText(entry.note.trim())}`);
        }

        const relatedLinks = new Set<string>();
        if (includePrivateContext) {
            for (const material of linkedMaterials) {
                relatedLinks.add(materialWikilinkById.get(material.id)!);
                for (const refId of materialVocabRefIds.get(material.id)!) {
                    if (refId === entry.id) continue;
                    const siblingLink = entryWikilinkById.get(refId);
                    if (siblingLink) relatedLinks.add(siblingLink);
                }
            }
        }
        if (relatedLinks.size) {
            sections.push(`## Related\n\n${[...relatedLinks].map(link => `- ${link}`).join('\n')}`);
        }

        return {
            id: entry.id,
            title,
            fileName: allocateUniqueFileName(sanitizeFileSlug(entry.term, `term-${index + 1}`), usedFileNames, nextFileSuffixBySlug),
            content: sections.join('\n\n'),
        };
    });

    const markdown = notes.map(note => note.content).join('\n\n---\n\n');
    return {markdown, notes, count: notes.length};
}

function escapeBibtexValue(value: string): string {
    return value
        .replace(/[\\{}%$&_#~^]/gu, char => BIBTEX_ESCAPE_MAP[char]!)
        .replace(/[\r\n]+/gu, ' ')
        .trim();
}

function createBibtexKey(material: MaterialRecord, year: number, used: Set<string>, nextSuffixByBase: Map<string, number>): string {
    const base = material.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, '')
        .slice(0, 20) || material.kind;
    const root = `${base}${year}`;
    if (!used.has(root)) {
        used.add(root);
        return root;
    }
    const suffix = nextSuffixByBase.get(root) ?? 2;
    const key = `${root}_${suffix}`;
    used.add(key);
    nextSuffixByBase.set(root, suffix + 1);
    return key;
}

function safePublicHttpUrl(url: string | undefined): string | undefined {
    if (!url) return undefined;
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
        parsed.username = '';
        parsed.password = '';
        return parsed.href;
    } catch {
        return undefined;
    }
}

function linkedEntriesForMaterial(material: MaterialRecord, entryById: ReadonlyMap<string, VocabularyEntry>): VocabularyEntry[] {
    const matched: VocabularyEntry[] = [];
    const seen = new Set<string>();
    for (const ref of material.references) {
        if (ref.kind !== 'vocabulary' || seen.has(ref.id)) continue;
        const entry = entryById.get(ref.id);
        if (entry) {
            seen.add(ref.id);
            matched.push(entry);
        }
    }
    return matched;
}

function buildMaterialNoteSummary(
    material: MaterialRecord,
    linkedEntries: readonly VocabularyEntry[],
): string {
    const lines: string[] = [];
    for (const ref of material.references) {
        if (ref.kind !== 'note') continue;
        const parts = [ref.excerpt?.trim(), ref.note?.trim()].filter(Boolean);
        if (parts.length) lines.push(parts.join(' — '));
    }
    for (const entry of linkedEntries) {
        const meaning = primaryTranslation(entry);
        lines.push(meaning ? `${entry.term}: ${meaning}` : entry.term);
    }
    return lines.join('\n');
}

/** 将阅读材料及其关联词条/笔记导出为 Zotero 可直接导入的标准 CSL-JSON、BibTeX 或 Markdown 笔记。 */
export function buildZoteroExport(
    materials: readonly MaterialRecord[],
    entries: readonly VocabularyEntry[],
    format: ZoteroExportFormat,
    options: ZoteroExportOptions = {},
): string {
    const includePrivateContext = options.includePrivateContext === true;
    const now = safeTimestamp(options.now, Date.now());
    const entryById = includePrivateContext || format === 'markdown-notes'
        ? new Map(entries.map(entry => [entry.id, entry]))
        : undefined;

    if (format === 'csl-json') {
        const items = materials.map(material => {
            const created = new Date(safeTimestamp(material.createdAt, now));
            const lastRead = typeof material.lastReadAt === 'number' && Number.isFinite(material.lastReadAt) && material.lastReadAt > 0
                ? material.lastReadAt
                : now;
            const accessed = new Date(lastRead);
            const url = includePrivateContext ? safePublicHttpUrl(material.source.url) : undefined;
            const note = includePrivateContext
                ? buildMaterialNoteSummary(material, linkedEntriesForMaterial(material, entryById!))
                : '';
            const cslType = material.kind === 'article'
                ? 'webpage'
                : material.kind === 'video'
                    ? 'motion_picture'
                    : 'document';
            return {
                id: material.id,
                type: cslType,
                title: material.title,
                issued: {'date-parts': [[created.getUTCFullYear(), created.getUTCMonth() + 1, created.getUTCDate()]]},
                accessed: {'date-parts': [[accessed.getUTCFullYear(), accessed.getUTCMonth() + 1, accessed.getUTCDate()]]},
                ...(url ? {URL: url} : {}),
                ...(material.topics.length ? {keyword: material.topics.join(', ')} : {}),
                ...(note ? {note} : {}),
            };
        });
        return JSON.stringify(items, null, 2);
    }

    if (format === 'bibtex') {
        const usedKeys = new Set<string>();
        const nextSuffixByBase = new Map<string, number>();
        return materials.map(material => {
            const created = new Date(safeTimestamp(material.createdAt, now));
            const year = created.getUTCFullYear();
            const month = created.getUTCMonth() + 1;
            const citeKey = createBibtexKey(material, year, usedKeys, nextSuffixByBase);
            const entryType = material.kind === 'article' ? 'online' : 'misc';
            const url = includePrivateContext ? safePublicHttpUrl(material.source.url) : undefined;
            const note = includePrivateContext
                ? buildMaterialNoteSummary(material, linkedEntriesForMaterial(material, entryById!))
                : '';
            const fields = [
                `  title = {${escapeBibtexValue(material.title)}}`,
                `  year = {${year}}`,
                `  month = {${month}}`,
                ...(url ? [`  url = {${escapeBibtexValue(url)}}`] : []),
                ...(material.topics.length ? [`  keywords = {${escapeBibtexValue(material.topics.join(', '))}}`] : []),
                ...(note ? [`  note = {${escapeBibtexValue(note)}}`] : []),
            ];
            return `@${entryType}{${citeKey},\n${fields.join(',\n')}\n}`;
        }).join('\n\n');
    }

    return materials.map(material => {
        const linked = linkedEntriesForMaterial(material, entryById!);
        const url = includePrivateContext ? safePublicHttpUrl(material.source.url) : undefined;
        const blocks: string[] = [`# ${escapeMarkdownInline(material.title)}`];
        const metaLines = [
            `- Type: ${escapeMarkdownInline(material.kind)}`,
            ...(material.topics.length ? [`- Topics: ${material.topics.map(escapeMarkdownInline).join(', ')}`] : []),
            ...(url ? [`- URL: ${escapeMarkdownInline(url)}`] : []),
        ];
        blocks.push(metaLines.join('\n'));
        if (includePrivateContext) {
            const materialNotes = material.references.filter(ref => ref.kind === 'note');
            if (materialNotes.length) {
                const noteBody = materialNotes.map(ref => {
                    const parts: string[] = [];
                    if (ref.excerpt?.trim()) parts.push(formatCalloutLines(ref.excerpt.trim()));
                    if (ref.note?.trim()) parts.push(escapeMarkdownText(ref.note.trim()));
                    return parts.join('\n\n');
                }).filter(Boolean).join('\n\n');
                if (noteBody) blocks.push(`## Notes\n\n${noteBody}`);
            }
        }
        if (linked.length) {
            const vocabLines = linked.map(entry => {
                const meaning = primaryTranslation(entry);
                const explanation = includePrivateContext && entry.note?.trim() ? ` — ${escapeMarkdownInline(entry.note)}` : '';
                return `- **${escapeMarkdownInline(entry.term)}**${meaning ? `: ${escapeMarkdownInline(meaning)}` : ''}${explanation}`;
            });
            blocks.push(`## Vocabulary\n\n${vocabLines.join('\n')}`);
        }
        return blocks.join('\n\n');
    }).join('\n\n---\n\n');
}
