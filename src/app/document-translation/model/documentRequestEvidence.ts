/**
 * @file src/app/document-translation/model/documentRequestEvidence.ts
 * 文件职责：解析文档翻译请求的上下文证据与命中术语统计，供阅读工作台证据面板展示与核对。
 * 主要内容：导出 DocumentRequestEvidenceState、RawRequestEvidence 等类型以及 computeDocumentRequestEvidence 纯函数，统一截断长度与术语去重排序。
 * 模块边界：纯计算模块，不持有 Vue ref 或发起任何网络/存储调用，仅依赖 @/src/app/document-translation 导出的术语匹配工具。
 */
import {
  findGlossaryMatches,
  getGlossaryScopeReason,
  resolveGlossaryEntries,
  serializeTranslationError,
  type Config,
  type ParsedDocument,
} from '@/src/app/document-translation';

export type DocumentRequestEvidenceKind = 'definition' | 'nearby' | 'section_opening' | 'previous_machine' | 'user_confirmed';

export interface DocumentRequestEvidenceItem {
  kind: DocumentRequestEvidenceKind;
  blockId: string;
  section: string;
  position: string;
  source: string;
  translation?: string;
}

export interface DocumentRequestGlossaryTerm {
  library: string;
  source: string;
  target: string;
  occurrences: number;
}

export interface DocumentRequestEvidenceState {
  segmentCount: number;
  contextEnabled: boolean;
  section: string;
  positions: string[];
  contextItems: DocumentRequestEvidenceItem[];
  glossaryOccurrences: number;
  glossaryTermCount: number;
  glossaryLibraryCount: number;
  glossaryTerms: DocumentRequestGlossaryTerm[];
  omittedGlossaryTerms: number;
}

export interface RawRequestEvidence {
  segments: readonly ParsedDocument['segments'][number][];
  discourseContext?: string;
  enableAIContext: boolean;
  sourceLanguage: string;
  targetLanguage: string;
  glossaryIds: string[] | null;
  glossaryEnabled: boolean;
  glossarySupported: boolean;
  glossaryLibraries: Config['glossaryLibraries'];
}

export function computeDocumentRequestEvidence(raw: RawRequestEvidence | null): DocumentRequestEvidenceState | null {
  if (!raw) return null;
  const {
    segments,
    discourseContext,
    enableAIContext,
    sourceLanguage,
    targetLanguage,
    glossaryIds,
    glossaryEnabled,
    glossarySupported,
    glossaryLibraries,
  } = raw;
  const kinds: readonly DocumentRequestEvidenceKind[] = ['definition', 'nearby', 'section_opening', 'previous_machine', 'user_confirmed'];
  let section = segments.find(segment => segment.contextLabel?.trim())?.contextLabel?.slice(0, 160) ?? '';
  let positions = [...new Set(segments.map(segment => [segment.contextLabel, segment.pathLabel, segment.timeStart, `段落 ${segment.id + 1}`]
    .filter(Boolean).join(' · ')))].slice(0, 8);
  let contextItems: DocumentRequestEvidenceItem[] = [];
  if (discourseContext) {
    try {
      const parsed: unknown = JSON.parse(discourseContext);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (record.version === 1) {
          if (!section && typeof record.section === 'string' && !/^(?:document|section:\d+)$/u.test(record.section)) {
            section = record.section.slice(0, 160);
          }
          const rawPositions = Array.isArray(record.positions) ? record.positions : [record.position];
          positions = [...new Set([
            ...positions,
            ...rawPositions
              .filter((position): position is string => typeof position === 'string' && Boolean(position.trim()))
              .map(position => position.slice(0, 160)),
          ])].slice(0, 8);
          if (Array.isArray(record.evidence)) {
            contextItems = record.evidence.flatMap((value): DocumentRequestEvidenceItem[] => {
              if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
              const item = value as Record<string, unknown>;
              if (
                !kinds.includes(item.kind as DocumentRequestEvidenceKind)
                || typeof item.blockId !== 'string'
                || typeof item.section !== 'string'
                || typeof item.position !== 'string'
                || typeof item.source !== 'string'
                || !item.source.trim()
                || (item.translation !== undefined && typeof item.translation !== 'string')
              ) return [];
              return [{
                kind: item.kind as DocumentRequestEvidenceKind,
                blockId: item.blockId.slice(0, 160),
                section: item.section.slice(0, 160),
                position: item.position.slice(0, 160),
                source: item.source.slice(0, 480),
                ...(typeof item.translation === 'string' && item.translation ? {translation: item.translation.slice(0, 480)} : {}),
              }];
            }).slice(0, 8);
          }
        }
      }
    } catch { /* 不显示无法核对的上下文协议 */ }
  }
  const glossaryContext = {text: segments.map(segment => segment.source), sourceLanguage, targetLanguage, pageUrl: undefined, glossaryIds};
  const glossaryTerms = glossaryEnabled && glossarySupported
    ? resolveGlossaryEntries(glossaryLibraries, glossaryContext).terms.flatMap(term => {
      const library = glossaryLibraries.find(candidate => getGlossaryScopeReason(candidate, glossaryContext) === 'eligible'
        && candidate.entries.some(entry => entry.source === term.source && entry.target === term.target && entry.caseSensitive === term.caseSensitive));
      return library ? [{...term, library: library.name}] : [];
    }) : [];
  const matchedTerms = new Map<string, DocumentRequestGlossaryTerm>();
  let glossaryOccurrences = 0;
  for (const segment of segments) {
    for (const {entry} of findGlossaryMatches(segment.source.normalize('NFC'), glossaryTerms)) {
      const key = JSON.stringify([entry.library, entry.source, entry.target]);
      const existing = matchedTerms.get(key);
      if (existing) existing.occurrences += 1;
      else matchedTerms.set(key, {library: entry.library, source: entry.source, target: entry.target, occurrences: 1});
      glossaryOccurrences += 1;
    }
  }
  const allGlossaryTerms = [...matchedTerms.values()].sort((left, right) => right.occurrences - left.occurrences || left.source.localeCompare(right.source));
  return {
    segmentCount: segments.length,
    contextEnabled: enableAIContext,
    section,
    positions,
    contextItems,
    glossaryOccurrences,
    glossaryTermCount: matchedTerms.size,
    glossaryLibraryCount: new Set(allGlossaryTerms.map(term => term.library)).size,
    glossaryTerms: allGlossaryTerms.slice(0, 8),
    omittedGlossaryTerms: Math.max(0, allGlossaryTerms.length - 8),
  };
}

export function documentFailureSummary(message: string, t: (key: string) => string): string {
  const {kind} = serializeTranslationError(message);
  return t(kind === 'unknown'
    ? 'document.translationRecovery.interrupted'
    : kind === 'bad-request' || kind === 'provider'
      ? 'document.translationRecovery.unavailable'
      : `translationStats.errorKind.${kind}`);
}

export function requestEvidenceKindLabel(kind: DocumentRequestEvidenceKind, t: (key: string) => string): string {
  switch (kind) {
    case 'definition': return t('document.requestEvidence.kind.definition');
    case 'nearby': return t('document.requestEvidence.kind.nearby');
    case 'section_opening': return t('document.requestEvidence.kind.sectionOpening');
    case 'previous_machine': return t('document.requestEvidence.kind.previousMachine');
    case 'user_confirmed': return t('document.requestEvidence.kind.userConfirmed');
  }
}

export function compatibleTranslationSettings(previous: string, current: string): boolean {
  const readSettings = (fingerprint: string) => {
    try {
      const value = JSON.parse(fingerprint);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
    } catch { return undefined; }
  };
  const before = readSettings(previous);
  const after = readSettings(current);
  if (!before || !after) return previous === current;
  const contentSettings = (value: Record<string, unknown>) => JSON.stringify([
    value.from, value.to, value.glossaryIds, value.glossaryRevision, value.documentAIContext,
  ]);
  return contentSettings(before) === contentSettings(after)
    && (before.service !== after.service || before.compositeConnection === after.compositeConnection);
}
