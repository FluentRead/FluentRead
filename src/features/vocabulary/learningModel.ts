/**
 * @file src/features/vocabulary/learningModel.ts
 * 文件职责：定义单词与句子学习收藏的领域数据模型与纯状态算法，复用轻量协议的公共消息合同，覆盖多语种原文、上下文、掌握度、复习队列、会话推进及导入导出。
 * 主要内容：包含收藏与复习扩展类型、导入导出、带平台和原始时间点的视频语境、解释合并与会话 guard；公共合同只在 protocol 定义；学习语境复用统一表达匹配，用一个索引和挖空结果选择真实原句，不重复扫描已选语境。
 * 模块边界：此文件不访问 IndexedDB、浏览器消息或 UI；repository 负责持久化和清洗，protocol 提供公共消息合同，VocabularyBook.vue 只调用这些纯函数驱动学习流程。
 */
import {createExpressionIndex, matchExpressions, type ExpressionIndex} from './domain/expressionMatcher';
import {
  VOCABULARY_BOOK_MESSAGE,
  VOCABULARY_BOOK_CHANGED_MESSAGE,
  type VocabularyContextInput as VocabularyWireContextInput,
  type VocabularyUpsertInput as VocabularyWireUpsertInput,
  type VocabularyScheduledReviewRating,
  type VocabularyListOptions,
  type VocabularyExportOptions,
} from './protocol';
export {VOCABULARY_BOOK_MESSAGE, VOCABULARY_BOOK_CHANGED_MESSAGE};
export type {
  VocabularyStatus,
  VocabularyReviewRating,
  VocabularyScheduledReviewRating,
  VocabularyListOptions,
  VocabularyExportOptions,
  VocabularyBookErrorCode,
  VocabularyBookResponse,
  VocabularyBookChangedMessage,
  VocabularyDocumentSource,
  VocabularyVideoSource,
} from './protocol';

import {
  VOCABULARY_BOOK_EXPORT_FORMAT,
  VOCABULARY_BOOK_EXPORT_VERSION,
  VOCABULARY_ENTRY_SCHEMA_VERSION,
  type VocabularyBookExport,
  type VocabularyContext,
  type VocabularyEntry,
  type VocabularyExportContext,
  type VocabularyExportEntry,
  type VocabularyMasteryLevel,
  type VocabularyReviewLog,
  type VocabularyTranslationSnapshot,
  type VocabularyTranslations,
} from '@/src/core/learning/vocabularyTypes';
export {vocabularyStudyPrompt} from '@/src/core/harness/vocabularyStudyPrompt';
export {
  VOCABULARY_BOOK_EXPORT_FORMAT,
  VOCABULARY_BOOK_EXPORT_VERSION,
  VOCABULARY_ENTRY_SCHEMA_VERSION,
};
export type {
  VocabularyBookExport,
  VocabularyContext,
  VocabularyEntry,
  VocabularyExportContext,
  VocabularyExportEntry,
  VocabularyMasteryLevel,
  VocabularyReviewLog,
  VocabularyTranslationSnapshot,
  VocabularyTranslations,
};

export const VOCABULARY_BOOK_MAX_ENTRIES = 5_000;
export const VOCABULARY_ENTRY_MAX_CONTEXTS = 8;
export const VOCABULARY_REVIEW_LOG_MAX_PER_ENTRY = 100;
export const VOCABULARY_LARGE_IMPORT_WARNING_BYTES = 20 * 1024 * 1024;
export const VOCABULARY_SOURCE_TEXT_MAX = 4_096;

/** 保留词或句子的表面文字，拒绝超长及无可学习文字的输入；不截断成另一个收藏身份。 */
export function normalizeLearningSourceText(value: unknown): string {
  if (typeof value !== 'string') return '';
  const text = value.normalize('NFC').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '').replace(/\s+/gu, ' ').trim();
  return text.length <= VOCABULARY_SOURCE_TEXT_MAX && /[\p{L}\p{N}]/u.test(text) ? text : '';
}

function sanitizeAnkiTsvCell(value: unknown): string {
  return String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();
}

/** 构建 Anki 文本导入格式，列名写入指令而不会被生成为卡片。 */
export function buildAnkiTsv(columns: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const columnHeader = columns.map(sanitizeAnkiTsvCell).join('\t');
  const dataRows = rows.map(row => row.map(sanitizeAnkiTsvCell).join('\t'));
  return [
    '#separator:tab',
    '#html:false',
    `#columns:${columnHeader}`,
    ...dataRows,
  ].join('\n');
}

export function vocabularyImportNeedsConfirmation(fileSize: number): boolean {
  return Number.isFinite(fileSize) && fileSize > VOCABULARY_LARGE_IMPORT_WARNING_BYTES;
}

/** 复用阅读中的原始坐标，用片段拼接掩盖所有完整表达，其他原文逐字保留。 */
function clozeWithIndex(context: string, index: ExpressionIndex): string {
  const source = String(context || '');
  const parts: string[] = [];
  let end = 0;
  for (const match of matchExpressions(source, index, Infinity)) {
    parts.push(source.slice(end, match.start), '____');
    end = match.end;
  }
  if (!parts.length) return '';
  parts.push(source.slice(end));
  return parts.join('');
}

function studyContextWithCloze(entry: Pick<VocabularyEntry, 'term' | 'contexts'>): {context: VocabularyContext; cloze: string} | undefined {
  if (!entry.contexts.length) return;
  const index = createExpressionIndex([{id: 'study', term: entry.term}]);
  for (const context of [...entry.contexts].sort((a, b) => b.capturedAt - a.capturedAt)) {
    const cloze = clozeWithIndex(context.text, index);
    if (cloze && /[\p{L}\p{N}]/u.test(cloze.replaceAll('____', ''))) return {context, cloze};
  }
}

/** 优先使用最近一次确实包含目标表达的原句，拒绝词条自身和无关上下文。 */
export function vocabularyStudyContext(entry: Pick<VocabularyEntry, 'term' | 'contexts'>): VocabularyContext | undefined {
  return studyContextWithCloze(entry)?.context;
}

/** 复习保留真实语境；同一次选择共享索引与挖空结果，不重复匹配已选句。 */
export function vocabularyReviewCloze(entry: Pick<VocabularyEntry, 'term' | 'contexts'>): string {
  return studyContextWithCloze(entry)?.cloze || '';
}

/** 列表只呈现短摘要，完整的历史回答在学习页保留为参考，不冒充词典释义。 */
export function vocabularyReferencePreview(value: string): string {
  return value.replace(/#{1,6}\s*/gu, '').replace(/[*`>]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 120);
}

/** 新收藏使用显式身份，旧句子仍可在句子列表中找回。 */
export function isVocabularySentence(entry: Pick<VocabularyEntry, 'term' | 'kind'>): boolean {
  if (entry.kind) return entry.kind === 'sentence';
  return /[.!?。！？][\s"'”’」』)]*$/u.test(entry.term) && (/[\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(entry.term));
}

/** 解释有自己的更新时刻，旧备份不能覆盖新解释或复活已清空的解释。 */
export function mergeVocabularyNotes(left: VocabularyEntry, right: VocabularyEntry): Pick<VocabularyEntry, 'note' | 'noteUpdatedAt'> {
  const latest = (right.noteUpdatedAt ?? 0) > (left.noteUpdatedAt ?? 0) ? right : left;
  return latest.noteUpdatedAt === undefined ? {} : {note: latest.note ?? '', noteUpdatedAt: latest.noteUpdatedAt};
}

export interface VocabularyContextInput extends VocabularyWireContextInput {
  text: string;
}

/**
 * 保持进行中的复习批次稳定，同时用最新持久化快照替换待复习卡片。已在其他位置
 * 删除或复习的卡片不再等待处理，无关的新到期卡片留到下一批次。
 */
export function reconcileVocabularyReviewQueue(
  queue: readonly VocabularyEntry[],
  latestEntries: readonly VocabularyEntry[],
  now = Date.now(),
): VocabularyEntry[] {
  const latestById = new Map(latestEntries.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const reconciled: VocabularyEntry[] = [];

  for (const queuedEntry of queue) {
    if (seen.has(queuedEntry.id)) continue;
    seen.add(queuedEntry.id);
    const latest = latestById.get(queuedEntry.id);
    if (!latest || latest.nextReviewAt === null || latest.nextReviewAt > now) continue;
    reconciled.push(latest);
  }

  return reconciled;
}

export interface VocabularyReviewSessionState {
  queue: VocabularyEntry[];
  completed: number;
  answerVisible: boolean;
}

export interface VocabularyReviewSessionProgress {
  current: VocabularyEntry | null;
  position: number;
  total: number;
}

export function createVocabularyReviewSession(
  queue: readonly VocabularyEntry[],
): VocabularyReviewSessionState {
  return {
    queue: [...queue],
    completed: 0,
    answerVisible: false,
  };
}

export function advanceVocabularyReviewSession(
  session: VocabularyReviewSessionState,
  entryId: string,
): VocabularyReviewSessionState {
  const containsEntry = session.queue.some((entry) => entry.id === entryId);
  return {
    queue: session.queue[0]?.id === entryId
      ? session.queue.slice(1)
      : session.queue.filter((entry) => entry.id !== entryId),
    completed: session.completed + (containsEntry ? 1 : 0),
    answerVisible: false,
  };
}

export function reconcileVocabularyReviewSession(
  session: VocabularyReviewSessionState,
  latestEntries: readonly VocabularyEntry[],
  now = Date.now(),
): VocabularyReviewSessionState {
  const previous = session.queue[0];
  const queue = reconcileVocabularyReviewQueue(session.queue, latestEntries, now);
  const next = queue[0];
  const currentChanged = !previous
    || !next
    || previous.id !== next.id
    || previous.updatedAt !== next.updatedAt
    || previous.reviewCount !== next.reviewCount;
  return {
    queue,
    completed: session.completed,
    answerVisible: currentChanged ? false : session.answerVisible,
  };
}

export function vocabularyReviewSessionProgress(
  session: VocabularyReviewSessionState,
): VocabularyReviewSessionProgress {
  const current = session.queue[0] ?? null;
  const total = session.completed + session.queue.length;
  return {
    current,
    position: current ? Math.min(session.completed + 1, total) : total,
    total,
  };
}

export interface VocabularyLifecycleGuard {
  isActive(): boolean;
  dispose(): void;
  runAfterReady(
    ready: PromiseLike<unknown>,
    initialize: () => void | PromiseLike<void>,
  ): Promise<boolean>;
}

/** 防止异步 mounted hook 在组件卸载后继续注册任务。 */
export function createVocabularyLifecycleGuard(): VocabularyLifecycleGuard {
  let active = true;
  return {
    isActive: () => active,
    dispose: () => {
      active = false;
    },
    async runAfterReady(ready, initialize) {
      await ready;
      if (!active) return false;
      await initialize();
      return active;
    },
  };
}

export interface VocabularyUpsertInput extends Omit<VocabularyWireUpsertInput, 'context' | 'contexts'> {
  context?: VocabularyContextInput;
  contexts?: VocabularyContextInput[];
}

export interface VocabularyReviewResult {
  entry: VocabularyEntry;
  log: VocabularyReviewLog;
}

export interface VocabularyRemovalSnapshot {
  entry: VocabularyEntry;
  reviewLogs: VocabularyReviewLog[];
}

/** 只向可信扩展设置页展示的撤销票据；正文与复习记录保留在后台数据库。 */
export type VocabularyUndoRecord = {id: string; createdAt: number; expiresAt: number} & (
  | {state: 'pending'; snapshot: VocabularyRemovalSnapshot}
  | {state: 'restored'}
);

export interface VocabularyUndoTicket {id: string; term: string; createdAt: number; expiresAt: number}

export interface VocabularyImportResult {
  inserted: number;
  updated: number;
  /** 无效、重复、发生冲突或因保留上限被裁剪的词条与日志数量。 */
  skipped: number;
  /** 按词条执行保留上限裁剪后仍存在的已导入复习日志数量。 */
  reviewLogsImported: number;
}

export type VocabularyGetByTermRequest = {
  type: typeof VOCABULARY_BOOK_MESSAGE;
  action: 'getByTerm';
  sourceLanguage: string;
  /** Beta 消息协议迁移期间保留，兼容仍使用 word 术语的调用方。 */
  targetLanguage?: string;
} & ({ term: string; word?: never } | { word: string; term?: never });

export type VocabularyBookRequest =
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'getRevision' }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'getBatch'; ids: string[] }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'list'; options?: VocabularyListOptions }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'get'; entryId: string }
  | VocabularyGetByTermRequest
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'upsert'; input: VocabularyUpsertInput }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'updateNote'; entryId: string; note: string }
  | {
      type: typeof VOCABULARY_BOOK_MESSAGE;
      action: 'review';
      entryId: string;
      rating: VocabularyScheduledReviewRating;
    }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'setMastery'; entryId: string }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'relearn'; entryId: string }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'getReviewLogs'; entryId: string }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'remove'; entryId: string }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'removeWithUndo'; entryId: string }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'listUndo' }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'restoreUndo' | 'discardUndo'; undoId: string }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'clear' }
  | {
      type: typeof VOCABULARY_BOOK_MESSAGE;
      action: 'exportData';
      options?: VocabularyExportOptions;
    }
  | { type: typeof VOCABULARY_BOOK_MESSAGE; action: 'importData'; data: unknown };
