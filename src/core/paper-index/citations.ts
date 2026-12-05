/**
 * @file src/core/paper-index/citations.ts
 * 文件职责：实现学术论文参考文献区解析、正文数字与作者年份引用抽取，以及 PDF 内部链接落点与文献条目的确定性映射。
 * 主要内容：识别 References/Bibliography/参考文献分节标题，拆分编号式与作者年份式条目并提取作者、年份和标题，解析 [1]、[1, 2]、[1-3] 与 Author et al., 2024 等正文引用，支持按落点页码与纵坐标匹配文献。
 * 模块边界：纯字符串与几何坐标算法，无 DOM、PDF.js 或网络副作用，所有输出受调用方长度与数量预算约束。
 */

import type {PaperAnchor, PaperCitationEntry, PaperLinkInput} from './types';

export interface ParsedBibliographyItem {
    readonly id: string;
    readonly kind: 'citation';
    readonly citeKey: string;
    readonly numericKeys: readonly number[];
    readonly authorYearKeys: readonly string[];
    readonly rawReference: string;
    readonly title?: string;
    readonly authors?: string;
    readonly year?: string;
    readonly targetAnchor: PaperAnchor;
}

export interface InlineCitationMatch {
    readonly label: string;
    readonly start: number;
    readonly end: number;
    readonly numericKeys: readonly number[];
    readonly authorYearKeys: readonly string[];
}

const REFERENCES_HEADING_PATTERN = /^(?:\d+(?:\.\d+)*\.?\s+)?(?:references|bibliography|works\s+cited|literature\s+cited|参考文献)\s*$/iu;
const NUMBERED_ENTRY_PREFIX = /^\s*(?:\[(\d{1,4})\]|(\d{1,4})\.)\s+(.+)$/su;
const YEAR_PATTERN = /\b((?:19|20)\d{2}[a-z]?)\b/u;
const MAX_EXPANDED_RANGE = 20;

export function isReferencesHeading(text: string): boolean {
    const trimmed = text.trim();
    return trimmed.length > 0 && trimmed.length <= 64 && REFERENCES_HEADING_PATTERN.test(trimmed);
}

export function normalizeAuthorYearKey(surname: string, year: string): string {
    const cleanSurname = surname
        .normalize('NFKD')
        .replace(/\p{Diacritic}/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/gu, '');
    const cleanYear = year.toLowerCase().replace(/[^0-9a-z]/gu, '');
    return cleanSurname && cleanYear ? `${cleanSurname}:${cleanYear}` : '';
}

function clampReferenceText(text: string, maxChars: number): string {
    const compact = text.replace(/\s+/gu, ' ').trim();
    return compact.length <= maxChars ? compact : `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function parseReferenceMetadata(body: string): {authors?: string; year?: string; title?: string; authorYearKeys: string[]} {
    const yearMatch = YEAR_PATTERN.exec(body);
    const year = yearMatch?.[1];
    let authors: string | undefined;
    let title: string | undefined;

    if (yearMatch && yearMatch.index > 0) {
        const beforeYear = body.slice(0, yearMatch.index).replace(/[(\s,.;:]+$/u, '').trim();
        if (beforeYear.length >= 2 && beforeYear.length <= 240) authors = beforeYear;
        const afterYear = body.slice(yearMatch.index + yearMatch[0].length).replace(/^[)\s.,;:]+/u, '').trim();
        const quotedTitle = /^["“]([^"”]{4,240})["”]/u.exec(afterYear)?.[1];
        const sentenceTitle = quotedTitle ?? afterYear.split(/(?<=[.!?])\s+/u)[0]?.replace(/\.$/u, '').trim();
        if (sentenceTitle && sentenceTitle.length >= 4 && sentenceTitle.length <= 260) title = sentenceTitle;
    } else {
        const parts = body.split(/\.\s+/u).map(part => part.trim()).filter(Boolean);
        if (parts.length >= 2) {
            authors = parts[0].slice(0, 240);
            title = parts[1].slice(0, 260);
        }
    }

    const authorYearKeys: string[] = [];
    if (year && authors) {
        const firstSurname = extractFirstAuthorSurname(authors);
        const key = normalizeAuthorYearKey(firstSurname, year);
        if (key) authorYearKeys.push(key);
    }

    return {authors, year, title, authorYearKeys};
}

function extractFirstAuthorSurname(authors: string): string {
    const clean = authors.replace(/^\s*(?:\[\d+\]|\d+\.)\s*/u, '').trim();
    const firstChunk = clean.split(/(?:,\s*and\s+|\s+and\s+|\s*&\s*|;)/iu)[0]!.trim();
    if (!firstChunk) return '';
    // "Vaswani, A." 格式逗号前是姓；"Ashish Vaswani" 格式末词是姓。
    const commaParts = firstChunk.split(',').map(part => part.trim()).filter(Boolean);
    if (commaParts.length >= 2 && /^[A-Z]\.?$/u.test(commaParts[1].split(/\s+/u)[0])) {
        return commaParts[0].split(/\s+/u).at(-1)!;
    }
    const tokens = commaParts[0].split(/\s+/u).filter(token => !/^(?:et|al\.?|jr\.?|sr\.?)$/iu.test(token));
    return tokens.at(-1) ?? '';
}

/** 将参考文献文本块拆分为独立条目，支持 `[1]`、`1.` 编号及作者年份式单条或换行多条。 */
export function parseBibliographyBlock(
    text: string,
    anchor: PaperAnchor,
    maxReferenceChars = 1200,
): ParsedBibliographyItem[] {
    const trimmed = text.trim();
    if (!trimmed || trimmed.length < 12) return [];

    // 若单个块内包含多条 `[n]` 文献，按 `[n]` 起点安全切分。
    const multiNumbered = trimmed.split(/(?=(?:^|\n)\s*\[\d{1,4}\]\s+)/u).map(part => part.trim()).filter(Boolean);
    const chunks = multiNumbered.length > 1
        ? multiNumbered
        : trimmed.split(/\n(?=\s*\d{1,4}\.\s+[A-Z\p{Script=Han}])/u).map(part => part.trim()).filter(Boolean);

    const items: ParsedBibliographyItem[] = [];
    for (const chunk of chunks) {
        const rawReference = clampReferenceText(chunk, maxReferenceChars);
        if (rawReference.length < 12) continue;
        const numbered = NUMBERED_ENTRY_PREFIX.exec(rawReference);
        if (numbered) {
            const num = Number(numbered[1] ?? numbered[2]);
            const body = numbered[3].trim();
            const meta = parseReferenceMetadata(body);
            items.push({
                id: `cit:${num}`,
                kind: 'citation',
                citeKey: `[${num}]`,
                numericKeys: [num],
                authorYearKeys: meta.authorYearKeys,
                rawReference,
                title: meta.title,
                authors: meta.authors,
                year: meta.year,
                targetAnchor: anchor,
            });
            continue;
        }
        const meta = parseReferenceMetadata(rawReference);
        if (!meta.authorYearKeys.length) continue;
        const primaryKey = meta.authorYearKeys[0];
        const labelAuthor = extractFirstAuthorSurname(meta.authors!);
        items.push({
            id: `cit:${primaryKey}`,
            kind: 'citation',
            citeKey: `${labelAuthor} et al., ${meta.year}`,
            numericKeys: [],
            authorYearKeys: meta.authorYearKeys,
            rawReference,
            title: meta.title,
            authors: meta.authors,
            year: meta.year,
            targetAnchor: anchor,
        });
    }
    return items;
}

function expandNumericList(inside: string): number[] {
    const numbers: number[] = [];
    const seen = new Set<number>();
    for (const part of inside.split(/\s*[,;]\s*/u)) {
        const range = /^(\d{1,4})\s*[–—-]\s*(\d{1,4})$/u.exec(part.trim());
        if (range) {
            const start = Number(range[1]);
            const end = Number(range[2]);
            if (start >= 1 && end >= start && end - start <= MAX_EXPANDED_RANGE) {
                for (let n = start; n <= end; n += 1) {
                    if (!seen.has(n)) {seen.add(n); numbers.push(n);}
                }
            }
            continue;
        }
        const num = Number(part.trim());
        if (num >= 1 && !seen.has(num)) {seen.add(num); numbers.push(num);}
    }
    return numbers;
}

const NUMERIC_CITATION_PATTERN = /\[(\d{1,4}(?:\s*(?:[,;]|[–—-])\s*\d{1,4})*)\]/gu;
const AUTHOR_YEAR_PAREN_PATTERN = /\(([^()]{4,140}?\b(?:19|20)\d{2}[a-z]?(?:;\s*[^()]{4,140}?\b(?:19|20)\d{2}[a-z]?)*)\)/gu;
const AUTHOR_YEAR_INLINE_PATTERN = /\b([A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]{1,28}(?:\s+et\s+al\.?|\s+(?:&|and)\s+[A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]{1,28}))(?:,?\s+|\s*\()((?:19|20)\d{2}[a-z]?)\)?/gu;
const AUTHOR_YEAR_CLAUSE_PATTERN = /([A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]{1,28})(?:\s+et\s+al\.?|\s+(?:&|and)\s+[A-Z][A-Za-zÀ-ÖØ-öø-ÿ'-]{1,28})?,?\s+((?:19|20)\d{2}[a-z]?)/gu;

/** 从正文句子中抽取数字引用（`[1]`、`[1, 2]`、`[1-3]`）与作者年份引用（`Author et al., 2024`）。 */
export function extractInlineCitations(text: string): InlineCitationMatch[] {
    const matches: InlineCitationMatch[] = [];
    const occupied: Array<{start: number; end: number}> = [];
    const overlapsOccupied = (start: number, end: number) =>
        occupied.some(span => start < span.end && end > span.start);

    for (const match of text.matchAll(NUMERIC_CITATION_PATTERN)) {
        const numericKeys = expandNumericList(match[1]);
        if (!numericKeys.length) continue;
        const start = match.index;
        const end = start + match[0].length;
        occupied.push({start, end});
        matches.push({label: match[0], start, end, numericKeys, authorYearKeys: []});
    }

    for (const match of text.matchAll(AUTHOR_YEAR_PAREN_PATTERN)) {
        const start = match.index;
        const end = start + match[0].length;
        const keys: string[] = [];
        for (const clause of match[1].matchAll(AUTHOR_YEAR_CLAUSE_PATTERN)) {
            const key = normalizeAuthorYearKey(clause[1], clause[2]);
            if (!keys.includes(key)) keys.push(key);
        }
        if (!keys.length) continue;
        occupied.push({start, end});
        matches.push({label: match[0], start, end, numericKeys: [], authorYearKeys: keys});
    }

    for (const match of text.matchAll(AUTHOR_YEAR_INLINE_PATTERN)) {
        const start = match.index;
        const end = start + match[0].length;
        if (overlapsOccupied(start, end)) continue;
        const surname = match[1].split(/\s+/u)[0];
        const key = normalizeAuthorYearKey(surname, match[2]);
        occupied.push({start, end});
        matches.push({label: match[0], start, end, numericKeys: [], authorYearKeys: [key]});
    }

    return matches.sort((left, right) => left.start - right.start);
}

/** 将 PDF.js 内部 Link 注释的落点页码与纵坐标映射到最近的文献条目（Tier 1 精确通道）。 */
export function matchLinkToBibliography(
    link: PaperLinkInput,
    citations: readonly PaperCitationEntry[],
): PaperCitationEntry | undefined {
    const samePage = citations.filter(entry => entry.targetAnchor?.pageNumber === link.targetPageNumber);
    if (!samePage.length) return undefined;

    if (link.label) {
        const inline = extractInlineCitations(link.label);
        for (const hit of inline) {
            const byNum = samePage.find(entry => hit.numericKeys.some(num => entry.numericKeys.includes(num)));
            if (byNum) return byNum;
            const byAuthor = samePage.find(entry => hit.authorYearKeys.some(key => entry.authorYearKeys.includes(key)));
            if (byAuthor) return byAuthor;
        }
    }

    if (link.targetNormY === undefined || !Number.isFinite(link.targetNormY)) return samePage[0];

    let best: PaperCitationEntry | undefined;
    let bestDistance = Infinity;
    for (const entry of samePage) {
        const rect = entry.targetAnchor?.rect;
        if (!rect) continue;
        const distance = link.targetNormY >= rect.y && link.targetNormY <= rect.y + rect.height
            ? 0
            : Math.min(Math.abs(link.targetNormY - rect.y), Math.abs(link.targetNormY - (rect.y + rect.height)));
        if (distance < bestDistance) {
            bestDistance = distance;
            best = entry;
        }
    }
    return bestDistance <= 0.14 ? best : undefined;
}
