import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: vi.fn()}}}));
import {
    clearParagraphDiagnosis,
    describeParagraphDiagnosis,
    findParagraphVerdict,
    getParagraphDiagnosisSnapshot,
    getParagraphDiagnosisSummary,
    MAX_TRACKED_PARAGRAPHS,
    PARAGRAPH_VERDICTS,
    recordParagraphVerdict,
    type ParagraphVerdict,
} from '@/src/features/full-page-translation/content/paragraphDiagnosis';
import {
    createFullPageDiagnosticTracker,
    recordFullPageParagraphOutcome,
    resolveParagraphVerdict,
} from '@/src/features/full-page-translation/content/runtimeDiagnostics';
import {collectSiteDiagnosticSnapshot, type CollectSiteDiagnosticSnapshotOptions} from '@/src/features/self-help/content/snapshotCollector';

let document: Document;

function resetDom(): void {
    document = parseHTML('<!doctype html><html><body></body></html>').document as unknown as Document;
}

function paragraph(parent: Node = document.body): HTMLElement {
    const node = document.createElement('p');
    parent.appendChild(node);
    return node;
}

describe('paragraph diagnosis registry', () => {
    beforeEach(() => {
        clearParagraphDiagnosis();
        resetDom();
    });
    afterEach(() => {
        vi.unstubAllGlobals();
        clearParagraphDiagnosis();
    });

    it('records the latest verdict per paragraph and keeps insertion order for re-records', () => {
        const first = paragraph();
        const second = paragraph();
        recordParagraphVerdict(first, 'noProse');
        recordParagraphVerdict(second, 'translated');
        recordParagraphVerdict(first, 'sameTarget');
        expect(getParagraphDiagnosisSnapshot()).toEqual([
            {node: second, verdict: 'translated'},
            {node: first, verdict: 'sameTarget'},
        ]);
    });

    it('summarises live paragraphs per verdict with zero-filled counts for every verdict', () => {
        expect(getParagraphDiagnosisSummary()).toEqual({
            tracked: 0,
            untranslated: 0,
            counts: Object.fromEntries(PARAGRAPH_VERDICTS.map(verdict => [verdict, 0])),
        });
        const verdicts: ParagraphVerdict[] = ['translated', 'translated', 'tooShort', 'ruleExcluded', 'excludedLanguage', 'unchanged', 'error'];
        for (const verdict of verdicts) recordParagraphVerdict(paragraph(), verdict);
        const summary = getParagraphDiagnosisSummary();
        expect(summary.tracked).toBe(7);
        expect(summary.untranslated).toBe(5);
        expect(summary.counts).toMatchObject({translated: 2, tooShort: 1, ruleExcluded: 1, excludedLanguage: 1, unchanged: 1, error: 1, noProse: 0, sameTarget: 0});
    });

    it('caps the registry at 2000 entries, evicting the oldest live record', () => {
        const nodes = Array.from({length: MAX_TRACKED_PARAGRAPHS + 5}, () => paragraph());
        for (const node of nodes) recordParagraphVerdict(node, 'translated');
        const snapshot = getParagraphDiagnosisSnapshot();
        expect(MAX_TRACKED_PARAGRAPHS).toBe(2000);
        expect(snapshot).toHaveLength(MAX_TRACKED_PARAGRAPHS);
        expect(snapshot[0]!.node).toBe(nodes[5]);
        expect(snapshot.at(-1)!.node).toBe(nodes.at(-1));
        expect(findParagraphVerdict(nodes[0]!)).toBeUndefined();
    });

    it('prunes garbage-collected nodes before evicting live records and during reads', () => {
        const dead = new Set<Node>();
        class FakeWeakRef {
            constructor(private readonly target: Node) {}
            deref(): Node | undefined { return dead.has(this.target) ? undefined : this.target; }
        }
        vi.stubGlobal('WeakRef', FakeWeakRef);
        const detached = Array.from({length: 10}, () => paragraph());
        for (const node of detached) recordParagraphVerdict(node, 'error');
        const survivors = Array.from({length: MAX_TRACKED_PARAGRAPHS - 10}, () => paragraph());
        for (const node of survivors) recordParagraphVerdict(node, 'translated');
        expect(getParagraphDiagnosisSnapshot()).toHaveLength(MAX_TRACKED_PARAGRAPHS);
        for (const node of detached) dead.add(node);
        // 超限时先清理已回收节点，不应淘汰任何仍存活的段落。
        const extra = paragraph();
        recordParagraphVerdict(extra, 'noProse');
        const snapshot = getParagraphDiagnosisSnapshot();
        expect(snapshot).toHaveLength(survivors.length + 1);
        expect(snapshot[0]!.node).toBe(survivors[0]);
        // 读取路径同样清除已回收记录。
        dead.add(extra);
        expect(getParagraphDiagnosisSummary().tracked).toBe(survivors.length);
    });

    it('finds the verdict on the element itself or its nearest annotated ancestor', () => {
        const article = paragraph();
        const inner = document.createElement('span');
        const deep = document.createElement('b');
        inner.appendChild(deep);
        article.appendChild(inner);
        const unrelated = paragraph();
        recordParagraphVerdict(article, 'ruleExcluded');
        expect(findParagraphVerdict(article)).toEqual({verdict: 'ruleExcluded', node: article, distance: 0});
        expect(findParagraphVerdict(deep)).toEqual({verdict: 'ruleExcluded', node: article, distance: 2});
        expect(findParagraphVerdict(unrelated)).toBeUndefined();
        clearParagraphDiagnosis();
        expect(findParagraphVerdict(article)).toBeUndefined();
    });

    it('ignores a recycled identity whose weak reference points at another node', () => {
        const node = paragraph();
        class OtherTargetRef {
            deref(): Node { return document.createElement('div'); }
        }
        vi.stubGlobal('WeakRef', OtherTargetRef);
        recordParagraphVerdict(node, 'translated');
        expect(findParagraphVerdict(node)).toBeUndefined();
    });

    it('describes paragraph verdicts as snapshot decisions without leaking text', () => {
        const target = paragraph();
        target.textContent = 'private paragraph body';
        const sibling = paragraph();
        expect(describeParagraphDiagnosis(target)).toBeNull();
        recordParagraphVerdict(target, 'sameTarget');
        recordParagraphVerdict(sibling, 'translated');
        recordParagraphVerdict(paragraph(), 'translated');
        const description = describeParagraphDiagnosis(target)!;
        expect(description).toEqual({kind: 'keep-original', reason: 'paragraph:sameTarget; session: translated=2, sameTarget=1'});
        expect(description.reason).not.toContain('private');
        expect(describeParagraphDiagnosis(sibling)!.kind).toBe('generic-candidate');
        const excluded = paragraph();
        recordParagraphVerdict(excluded, 'ruleExcluded');
        expect(describeParagraphDiagnosis(excluded)!.kind).toBe('ignored');
    });
});

describe('full-page outcome wiring', () => {
    beforeEach(() => {
        clearParagraphDiagnosis();
        resetDom();
    });
    afterEach(() => clearParagraphDiagnosis());

    it.each([
        [{status: 'committed'}, 'translated'],
        [{status: 'failed'}, 'error'],
        [{status: 'unchanged', skipReason: 'same-target'}, 'sameTarget'],
        [{status: 'unchanged', skipReason: 'excluded-language'}, 'excludedLanguage'],
        [{status: 'unchanged', skipReason: 'empty'}, 'noProse'],
        [{status: 'unchanged', skipReason: 'provider-unchanged'}, 'unchanged'],
        [{status: 'unchanged', skipReason: 'toString'}, 'unchanged'],
        [{status: 'unchanged'}, 'unchanged'],
        [{status: 'owned'}, null],
        [{status: 'stale'}, null],
        [{status: 'empty'}, null],
    ])('maps outcome %j to %s', (outcome, expected) => {
        expect(resolveParagraphVerdict(outcome)).toBe(expected);
    });

    it('records terminal outcomes only and clears the registry with the session', () => {
        const done = paragraph();
        const retrying = paragraph();
        recordFullPageParagraphOutcome(done, {status: 'unchanged', skipReason: 'same-target'});
        recordFullPageParagraphOutcome(retrying, {status: 'stale'});
        expect(getParagraphDiagnosisSnapshot()).toEqual([{node: done, verdict: 'sameTarget'}]);

        const tracker = createFullPageDiagnosticTracker();
        tracker.clearSession({
            initialRootDiscoveryDone: true,
            sameTargetSkippedCount: 1,
            excludedLanguageSkippedCount: 0,
            notifiedSameLanguage: false,
            hasEverTranslated: false,
            recordedSameLanguageAttempt: false,
        } as never);
        expect(getParagraphDiagnosisSnapshot()).toEqual([]);
    });
});

describe('self-help snapshot integration', () => {
    beforeEach(() => {
        clearParagraphDiagnosis();
        resetDom();
    });
    afterEach(() => clearParagraphDiagnosis());

    const collect = (target: Element, extra: CollectSiteDiagnosticSnapshotOptions = {}) => collectSiteDiagnosticSnapshot(target, {
        url: 'https://news.example.com/story',
        readComputedStyle: () => null,
        ...extra,
    });

    it('explains why a picked paragraph was not translated in the bundle target decision', () => {
        const target = paragraph();
        target.textContent = 'Hello world';
        recordParagraphVerdict(target, 'sameTarget');
        recordParagraphVerdict(paragraph(), 'translated');
        const bundle = collect(target);
        expect(bundle.adaptationTrace.targetDecision).toEqual({
            kind: 'keep-original',
            reason: 'paragraph:sameTarget; session: translated=1, sameTarget=1',
        });
    });

    it('keeps caller-provided decisions and defaults when no verdict exists', () => {
        const target = paragraph();
        expect(collect(target).adaptationTrace.targetDecision).toEqual({kind: 'generic-candidate', reason: 'unspecified'});
        recordParagraphVerdict(target, 'error');
        expect(collect(target, {targetDecisionKind: 'omit'}).adaptationTrace.targetDecision.kind).toBe('omit');
        expect(collect(target, {targetDecisionReason: 'custom'}).adaptationTrace.targetDecision).toEqual({
            kind: 'generic-candidate',
            reason: 'custom',
        });
    });
});
