/**
 * @file src/features/full-page-translation/content/paragraphDiagnosis.ts
 *
 * 文件职责：为“这段为什么没有被翻译？”提供有界、可检视且不会拖住宿主页面节点的段落判定登记表。
 * 主要内容：导出 PARAGRAPH_VERDICTS、MAX_TRACKED_PARAGRAPHS、recordParagraphVerdict、getParagraphDiagnosisSnapshot、getParagraphDiagnosisSummary、findParagraphVerdict、describeParagraphDiagnosis 与 clearParagraphDiagnosis；每个段落只保留最新判定（translated / noProse / tooShort / sameTarget / excludedLanguage / ruleExcluded / unchanged / error），以 WeakRef 持有节点并在超过 2000 条上限时先清除已回收引用再淘汰最旧记录，SPA 中被站点丢弃的节点可被垃圾回收。
 * 模块边界：纯内存登记，不读取配置、不触碰 DOM、不持久化也不上传；仅保存节点弱引用与判定枚举，不保存任何段落文本。
 */

import type {SiteDiagnosticTargetDecisionKind} from '@/src/services/diagnostics/siteSnapshotReport';

export const PARAGRAPH_VERDICTS = [
    'translated',
    'noProse',
    'tooShort',
    'sameTarget',
    'excludedLanguage',
    'ruleExcluded',
    'unchanged',
    'error',
] as const;

export type ParagraphVerdict = typeof PARAGRAPH_VERDICTS[number];

export interface ParagraphDiagnosisEntry {
    node: Node;
    verdict: ParagraphVerdict;
}

export interface ParagraphDiagnosisSummary {
    /** 仍存活节点上的最新判定总数。 */
    tracked: number;
    /** 未翻译（非 translated）的段落数。 */
    untranslated: number;
    counts: Readonly<Record<ParagraphVerdict, number>>;
}

export interface ParagraphDiagnosisDescription {
    kind: SiteDiagnosticTargetDecisionKind;
    /** 形如 `paragraph:sameTarget; session: translated=12, sameTarget=3`，不含任何正文。 */
    reason: string;
}

export const MAX_TRACKED_PARAGRAPHS = 2000;

interface TrackedParagraph {
    readonly ref: WeakRef<Node>;
    readonly verdict: ParagraphVerdict;
}

// Map 保持插入顺序：重新记录会先删除再写入，使最旧记录始终排在最前。
const tracked = new Map<number, TrackedParagraph>();
const paragraphIds = new WeakMap<Node, number>();
let nextParagraphId = 0;

function pruneDeadReferences(): void {
    for (const [id, entry] of tracked) {
        if (entry.ref.deref() === undefined) tracked.delete(id);
    }
}

/** 记录某个段落节点的最新判定；超过上限时先清除已回收节点，再淘汰最旧记录。 */
export function recordParagraphVerdict(node: Node, verdict: ParagraphVerdict): void {
    let id = paragraphIds.get(node);
    if (id === undefined) {
        id = nextParagraphId++;
        paragraphIds.set(node, id);
    }
    tracked.delete(id);
    tracked.set(id, {ref: new WeakRef(node), verdict});
    if (tracked.size <= MAX_TRACKED_PARAGRAPHS) return;
    pruneDeadReferences();
    while (tracked.size > MAX_TRACKED_PARAGRAPHS) {
        tracked.delete(tracked.keys().next().value!);
    }
}

function forEachLiveParagraph(visit: (node: Node, verdict: ParagraphVerdict) => void): void {
    for (const [id, entry] of tracked) {
        const node = entry.ref.deref();
        if (node === undefined) tracked.delete(id);
        else visit(node, entry.verdict);
    }
}

/** 返回仍存活节点的判定快照（最旧在前）；同时清除已被回收的记录。 */
export function getParagraphDiagnosisSnapshot(): ParagraphDiagnosisEntry[] {
    const snapshot: ParagraphDiagnosisEntry[] = [];
    forEachLiveParagraph((node, verdict) => snapshot.push({node, verdict}));
    return snapshot;
}

/** 各判定的存活段落计数，供自助诊断回答“为什么没翻译”。 */
export function getParagraphDiagnosisSummary(): ParagraphDiagnosisSummary {
    const counts = Object.fromEntries(PARAGRAPH_VERDICTS.map(verdict => [verdict, 0])) as Record<ParagraphVerdict, number>;
    let trackedCount = 0;
    forEachLiveParagraph((_node, verdict) => {
        counts[verdict] += 1;
        trackedCount += 1;
    });
    return {tracked: trackedCount, untranslated: trackedCount - counts.translated, counts};
}

/** 查找元素自身或最近祖先的最新判定；返回命中的节点和距离（0 为自身）。 */
export function findParagraphVerdict(element: Node): {verdict: ParagraphVerdict; node: Node; distance: number} | undefined {
    let distance = 0;
    for (let node: Node | null = element; node; node = node.parentNode) {
        const id = paragraphIds.get(node);
        const entry = id === undefined ? undefined : tracked.get(id);
        if (entry?.ref.deref() === node) return {verdict: entry.verdict, node, distance};
        distance += 1;
    }
    return undefined;
}

function decisionKindFor(verdict: ParagraphVerdict): SiteDiagnosticTargetDecisionKind {
    if (verdict === 'translated') return 'generic-candidate';
    return verdict === 'ruleExcluded' ? 'ignored' : 'keep-original';
}

/**
 * 把目标元素的判定和本页分布压缩为诊断快照可用的决策说明；
 * 该元素及其祖先均无记录时返回 null，由调用方沿用原有默认值。
 */
export function describeParagraphDiagnosis(element: Node): ParagraphDiagnosisDescription | null {
    const found = findParagraphVerdict(element);
    if (!found) return null;
    const {counts} = getParagraphDiagnosisSummary();
    const distribution = PARAGRAPH_VERDICTS
        .filter(verdict => counts[verdict] > 0)
        .map(verdict => `${verdict}=${counts[verdict]}`)
        .join(', ');
    return {kind: decisionKindFor(found.verdict), reason: `paragraph:${found.verdict}; session: ${distribution}`};
}

/** 清空登记表；会话结束或路由切换时调用，节点标识仍由 WeakMap 自动回收。 */
export function clearParagraphDiagnosis(): void {
    tracked.clear();
}
