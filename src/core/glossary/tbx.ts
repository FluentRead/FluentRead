/**
 * @file src/core/glossary/tbx.ts
 * 文件职责：实现 ISO 30042 标准 TBX v2（martif）与 TBX v3（tbx）术语库的双向解析与序列化，无缝融入 FluentRead 术语库导入导出模型。
 * 主要内容：基于防 XXE 的安全 XML 解析器读取 TBX v2/v3 概念条、语言节、术语节点与大小写元信息，支持多语言对自动分组与保留原文条目，并将 GlossaryLibrary 稳定序列化为可互通且精确回导的标准 TBX XML。
 * 模块边界：位于 src/core/glossary 纯领域层，仅依赖 safeXml 与同目录 glossary model，不接触文件系统、UI 组件或翻译网络。
 */

import {
    parseSafeXml,
    SafeXmlError,
    serializeSafeXml,
    xmlAttr,
    xmlChildElements,
    xmlLocalName,
    xmlTextContent,
    type SafeXmlElement,
} from '../xml/safeXml';
import {
    cleanGlossaryText,
    GLOSSARY_LIMITS,
    normalizeGlossaryLanguage,
    type GlossaryLibrary,
} from './model';

export type TbxVersion = 'v2' | 'v3';

export interface TbxParsedEntry {
    readonly source: string;
    readonly target: string;
    readonly caseSensitive: boolean;
}

export interface TbxParsedLibrary {
    readonly name: string;
    readonly sourceLanguage: string;
    readonly targetLanguage: string;
    readonly entries: TbxParsedEntry[];
}

export interface TbxParseResult {
    readonly version: TbxVersion | 'unknown';
    readonly libraries: TbxParsedLibrary[];
    readonly warnings: string[];
    readonly errors: string[];
    readonly totalEntries: number;
}

export interface ParseTbxGlossaryOptions {
    readonly sourceLanguage?: string;
    readonly targetLanguage?: string;
}

export interface SerializeTbxGlossaryOptions {
    readonly version?: TbxVersion;
}

interface ExtractedTbxTerm {
    readonly text: string;
    readonly caseSensitive: boolean;
    readonly keepOriginal: boolean;
}

interface ExtractedLangGroup {
    readonly rawLang: string;
    readonly language: string;
    readonly terms: ExtractedTbxTerm[];
}

function parseTbxBoolean(value: string): boolean {
    return ['true', '1', 'yes', '是'].includes(value.trim().toLowerCase());
}

function parseTbxLanguage(raw: string | undefined, errors: string[], context: string): string {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) return '';
    const lower = trimmed.toLowerCase();
    if (lower === 'und' || lower === 'auto') return '';
    const normalized = normalizeGlossaryLanguage(trimmed);
    if (!normalized) {
        errors.push(`${context} 语言代码无效：${trimmed}。`);
        return '';
    }
    return normalized;
}

function extractHeaderTitle(root: SafeXmlElement, version: TbxVersion): string {
    const header = xmlChildElements(root, version === 'v3' ? 'tbxHeader' : 'martifHeader')[0];
    const fileDesc = header ? xmlChildElements(header, 'fileDesc')[0] : undefined;
    const titleStmt = fileDesc ? xmlChildElements(fileDesc, 'titleStmt')[0] : undefined;
    const titleNode = titleStmt ? xmlChildElements(titleStmt, 'title')[0] : undefined;
    return titleNode ? cleanGlossaryText(xmlTextContent(titleNode)) : '';
}

function extractTermFromContainer(container: SafeXmlElement): ExtractedTbxTerm | null {
    const termGroup = xmlLocalName(container.name) === 'ntig'
        ? (xmlChildElements(container, 'termGrp')[0] ?? container)
        : container;
    const termElement = xmlChildElements(termGroup, 'term')[0];
    if (!termElement) return null;
    const text = xmlTextContent(termElement);
    const notes = [
        ...xmlChildElements(termGroup, 'termNote'),
        ...(termGroup === container ? [] : xmlChildElements(container, 'termNote')),
    ];
    let caseSensitive = false;
    let keepOriginal = false;
    for (const note of notes) {
        const type = (xmlAttr(note, 'type') ?? '').trim().toLowerCase();
        const noteText = xmlTextContent(note).trim();
        if (type === 'casesensitive') {
            caseSensitive = parseTbxBoolean(noteText);
        } else if (type === 'administrativestatus' && noteText.toLowerCase() === 'keeporiginal') {
            keepOriginal = true;
        }
    }
    return {text, caseSensitive, keepOriginal};
}

function extractLangGroups(conceptElement: SafeXmlElement, version: TbxVersion, errors: string[], conceptLabel: string): ExtractedLangGroup[] {
    const langTag = version === 'v3' ? 'langSec' : 'langSet';
    const groups: ExtractedLangGroup[] = [];
    for (const langEl of xmlChildElements(conceptElement, langTag)) {
        const rawLang = (xmlAttr(langEl, 'lang') ?? '').trim();
        const language = parseTbxLanguage(rawLang, errors, conceptLabel);
        const containers = version === 'v3'
            ? xmlChildElements(langEl, 'termSec')
            : [...xmlChildElements(langEl, 'tig'), ...xmlChildElements(langEl, 'ntig')];
        const terms: ExtractedTbxTerm[] = [];
        for (const container of containers) {
            const term = extractTermFromContainer(container);
            if (term) terms.push(term);
        }
        if (terms.length > 0) groups.push({rawLang, language, terms});
    }
    return groups;
}

function selectSourceAndTargets(
    groups: readonly ExtractedLangGroup[],
    preferredSource: string,
    preferredTarget: string,
): {source: ExtractedLangGroup; targets: ExtractedLangGroup[]} {
    let sourceIndex = 0;
    if (preferredSource) {
        const matched = groups.findIndex((group) => group.language === preferredSource);
        if (matched >= 0) sourceIndex = matched;
    }
    const source = groups[sourceIndex];
    let targets = groups.filter((_, index) => index !== sourceIndex);
    if (preferredTarget) {
        const matchedTargets = targets.filter((group) => group.language === preferredTarget);
        if (matchedTargets.length > 0) targets = matchedTargets;
    }
    return {source, targets};
}

/** 解析 TBX v2/v3 XML 文本并按语言对分组生成可供导入校验的术语库列表。 */
export function parseTbxGlossary(xmlText: string, options: ParseTbxGlossaryOptions = {}): TbxParseResult {
    const warnings: string[] = [];
    const errors: string[] = [];
    let root: SafeXmlElement;
    try {
        root = parseSafeXml(xmlText, {maxBytes: GLOSSARY_LIMITS.importBytes});
    } catch (error) {
        return {version: 'unknown', libraries: [], warnings, errors: [(error as SafeXmlError).message], totalEntries: 0};
    }

    const rootLocal = xmlLocalName(root.name);
    let version: TbxVersion;
    if (rootLocal === 'tbx') version = 'v3';
    else if (rootLocal === 'martif') version = 'v2';
    else {
        errors.push(`不支持的 TBX 根元素 <${root.name}>，预期 <tbx> 或 <martif>。`);
        return {version: 'unknown', libraries: [], warnings, errors, totalEntries: 0};
    }

    const body = xmlChildElements(root, 'text').flatMap((textNode) => xmlChildElements(textNode, 'body'))[0];
    if (!body) {
        errors.push('TBX 文件缺少 <body> 术语主体节点。');
        return {version, libraries: [], warnings, errors, totalEntries: 0};
    }

    const baseName = extractHeaderTitle(root, version) || '导入的术语库';
    const rootDefaultSource = parseTbxLanguage(xmlAttr(root, 'lang'), errors, 'TBX 根元素');
    const preferredSource = options.sourceLanguage ? normalizeGlossaryLanguage(options.sourceLanguage) : rootDefaultSource;
    const preferredTarget = options.targetLanguage ? normalizeGlossaryLanguage(options.targetLanguage) : '';
    const conceptTag = version === 'v3' ? 'conceptEntry' : 'termEntry';
    const concepts = xmlChildElements(body, conceptTag);
    const grouped = new Map<string, TbxParsedLibrary>();
    let totalEntries = 0;

    concepts.forEach((concept, index) => {
        const label = `第 ${index + 1} 个概念条`;
        const langGroups = extractLangGroups(concept, version, errors, label);
        if (langGroups.length === 0) {
            warnings.push(`${label} 不包含有效术语节点，已跳过。`);
            return;
        }
        const {source, targets} = selectSourceAndTargets(langGroups, preferredSource, preferredTarget);
        if (targets.length === 0) {
            const keepItems = source.terms.filter((term) => term.keepOriginal);
            if (keepItems.length === 0) {
                warnings.push(`${label} 仅包含单一语言节，无法形成源译词对，已跳过。`);
                return;
            }
            const key = `${source.language}:`;
            let targetLibrary = grouped.get(key);
            if (!targetLibrary) {
                targetLibrary = {name: baseName, sourceLanguage: source.language, targetLanguage: '', entries: []};
                grouped.set(key, targetLibrary);
            }
            for (const item of keepItems) {
                totalEntries += 1;
                targetLibrary.entries.push({source: item.text, target: '', caseSensitive: item.caseSensitive});
            }
            return;
        }

        for (const targetGroup of targets) {
            const primaryTarget = targetGroup.terms[0];
            const key = `${source.language}:${targetGroup.language}`;
            let targetLibrary = grouped.get(key);
            if (!targetLibrary) {
                targetLibrary = {
                    name: baseName,
                    sourceLanguage: source.language,
                    targetLanguage: targetGroup.language,
                    entries: [],
                };
                grouped.set(key, targetLibrary);
            }
            for (const sourceTerm of source.terms) {
                totalEntries += 1;
                targetLibrary.entries.push({
                    source: sourceTerm.text,
                    target: primaryTarget.text,
                    caseSensitive: sourceTerm.caseSensitive || primaryTarget.caseSensitive,
                });
            }
        }
    });

    const libraries = [...grouped.values()].map((library) => (
        grouped.size > 1 && library.targetLanguage
            ? {...library, name: `${library.name} (${library.targetLanguage})`}
            : library
    ));
    if (libraries.length > 1) {
        warnings.push(`已按语言分成 ${libraries.length} 个术语库，请分别确认适用语言。`);
    }

    return {version, libraries, warnings, errors, totalEntries};
}

function buildTermNotes(caseSensitive: boolean, keepOriginal: boolean): SafeXmlElement[] {
    const notes: SafeXmlElement[] = [];
    if (caseSensitive) {
        notes.push({
            kind: 'element',
            name: 'termNote',
            attributes: {type: 'caseSensitive'},
            children: [{kind: 'text', value: 'true'}],
        });
    }
    if (keepOriginal) {
        notes.push({
            kind: 'element',
            name: 'termNote',
            attributes: {type: 'administrativeStatus'},
            children: [{kind: 'text', value: 'keepOriginal'}],
        });
    }
    return notes;
}

/** 将术语库序列化为标准 TBX v3（默认）或 TBX v2 XML 字符串。 */
export function serializeGlossaryToTbx(library: GlossaryLibrary, options: SerializeTbxGlossaryOptions = {}): string {
    const version = options.version ?? 'v3';
    const srcLang = library.sourceLanguage || 'und';
    const tgtLang = library.targetLanguage || 'und';
    const conceptTag = version === 'v3' ? 'conceptEntry' : 'termEntry';
    const langTag = version === 'v3' ? 'langSec' : 'langSet';
    const termContainerTag = version === 'v3' ? 'termSec' : 'tig';
    const headerTag = version === 'v3' ? 'tbxHeader' : 'martifHeader';

    const concepts: SafeXmlElement[] = library.entries.map((entry, index) => {
        const keepOriginal = entry.target === '';
        const sourceTerm: SafeXmlElement = {
            kind: 'element',
            name: termContainerTag,
            attributes: {},
            children: [
                {kind: 'element', name: 'term', attributes: {}, children: [{kind: 'text', value: entry.source}]},
                ...buildTermNotes(entry.caseSensitive, keepOriginal && !library.targetLanguage),
            ],
        };
        const langChildren: SafeXmlElement[] = [
            {kind: 'element', name: langTag, attributes: {'xml:lang': srcLang}, children: [sourceTerm]},
        ];
        if (!keepOriginal || library.targetLanguage) {
            const targetTerm: SafeXmlElement = {
                kind: 'element',
                name: termContainerTag,
                attributes: {},
                children: [
                    {
                        kind: 'element',
                        name: 'term',
                        attributes: {},
                        children: entry.target ? [{kind: 'text', value: entry.target}] : [],
                    },
                ],
            };
            langChildren.push({
                kind: 'element',
                name: langTag,
                attributes: {'xml:lang': tgtLang},
                children: [targetTerm],
            });
        }
        return {
            kind: 'element',
            name: conceptTag,
            attributes: {id: `c-${index + 1}`},
            children: langChildren,
        };
    });

    const header: SafeXmlElement = {
        kind: 'element',
        name: headerTag,
        attributes: {},
        children: [
            {
                kind: 'element',
                name: 'fileDesc',
                attributes: {},
                children: [
                    {
                        kind: 'element',
                        name: 'titleStmt',
                        attributes: {},
                        children: [
                            {kind: 'element', name: 'title', attributes: {}, children: [{kind: 'text', value: library.name}]},
                        ],
                    },
                    {
                        kind: 'element',
                        name: 'sourceDesc',
                        attributes: {},
                        children: [
                            {kind: 'element', name: 'p', attributes: {}, children: [{kind: 'text', value: 'Exported by FluentRead'}]},
                        ],
                    },
                ],
            },
        ],
    };

    const bodyNode: SafeXmlElement = {
        kind: 'element',
        name: 'text',
        attributes: {},
        children: [{kind: 'element', name: 'body', attributes: {}, children: concepts}],
    };

    const root: SafeXmlElement = version === 'v3'
        ? {
            kind: 'element',
            name: 'tbx',
            attributes: {
                style: 'dca',
                type: 'TBX-Core',
                'xml:lang': srcLang,
                xmlns: 'urn:iso:std:iso:30042:ed-2',
            },
            children: [header, bodyNode],
        }
        : {
            kind: 'element',
            name: 'martif',
            attributes: {type: 'TBX', 'xml:lang': srcLang},
            children: [header, bodyNode],
        };

    return serializeSafeXml(root, {declaration: true, indent: '  '});
}
