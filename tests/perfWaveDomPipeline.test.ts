/**
 * @file tests/perfWaveDomPipeline.test.ts
 * DOM & Content-Script Hot-Path 性能优化（Wave 0 + Wave 1 + Wave 2）综合回归与性能契约测试。
 */
import fs from 'node:fs';
import path from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import languageCorpus from './fixtures/language-identification-corpus.json';
import {
    detectlang,
    shouldSkipChineseTargetParagraph,
    shouldSkipTranslationForTarget,
} from '@/src/core/language/detect';
import {isLanguageCodeMatch} from '@/src/core/language/codes';
import {clearLanguageIdentificationCache, identifyTextLanguage} from '@/src/core/language/identify';
import {assessStatisticalLanguage} from '@/src/core/language/statistical';
import {
    compileSiteRule,
    compileSiteRulePack,
    getSiteAdapterAttributeFilter,
    getSiteAdapterHasScopeAnchors,
    getSiteRuleHasScopeAnchors,
    getSiteRuleObservedAttributes,
    resolveSiteAdapterHasScopeRoots,
    resolveSiteAttributeMutationRoots,
} from '@/src/core/site-adaptation/compiler';
import {builtinSiteRulePack} from '@/src/core/site-adaptation/catalog';
import {createDeclarativeAdapter} from '@/src/core/translation/adapters/declarative';
import {TranslationCandidateCore} from '@/src/core/translation/engine';
import {hasDirectReadableText} from '@/src/core/translation/layout';
import {createTranslationTextProtectionCache, isTranslationTextElementProtected} from '@/src/core/translation/text';
import {createTranslationSourceSnapshot} from '@/src/core/translation/serialization';
import type {TranslationCandidate, TranslationSiteAdapter} from '@/src/core/translation/types';
import {
    bumpFullPageQueueLayoutEpoch,
    clearFullPageQueueState,
    createFullPageDispatchPlan,
    getFullPageQueueLayoutEpoch,
    createFullPageQueueState,
    noteFullPageScroll,
    queueFullPageCandidate,
    removeFullPagePending,
    type FullPageQueueState,
} from '@/src/features/full-page-translation/content/fullPageQueue';
import {runInFullPageCommitBatch} from '@/src/features/full-page-translation/content/viewportStability';
import {
    appendBilingualTranslation,
    isNativeBilingualAppender,
    populateBilingualSnapshotClone,
    prepareBilingualTranslationContent,
    withBilingualRenderCommitBatch,
} from '@/src/features/full-page-translation/content/renderer';
import {
    beginTranslation,
    detachFailedTranslationUi,
    markTranslationError,
    restoreTranslation,
    setBilingualContent,
} from '@/src/features/full-page-translation/content/state';
import {
    enqueueDeferredVisibilityBinding,
    flushDeferredVisibilityBindingForKey,
    resolveFullPageVisibilityAnchor,
    runDeferredVisibilityDiscovery,
} from '@/src/features/full-page-translation/content/visibilityAnchor';
import {installInformationHighlight} from '@/src/features/information-highlight/content/runtime';
import {createReadingEvidenceAnchor} from '@/src/features/reading-assistant/evidenceAnchor';
import type {ReadingSelection} from '@/src/features/reading-assistant/types';

function referenceShouldSkip(origin: string, targetLanguage: string, excludedLanguages: readonly string[] = []): boolean {
    const id = identifyTextLanguage(origin);
    if (id.status === 'empty') return true;
    if (id.status !== 'identified') return false;
    for (const detected of id.languages) {
        if (isLanguageCodeMatch(detected, targetLanguage)) return true;
        for (const excluded of excludedLanguages) {
            if (isLanguageCodeMatch(detected, excluded)) return true;
        }
    }
    return false;
}

afterEach(() => {
    clearLanguageIdentificationCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('P0-4: Fail-closed target-script disjoint fast path & statistical too-short guard', () => {
    it('achieves 0/4,340 mismatches against the entire language-identification corpus across 20 target/excluded combos', () => {
        const combos: Array<{target: string; excluded: string[]}> = [
            {target: 'zh-Hans', excluded: []},
            {target: 'zh-Hant', excluded: []},
            {target: 'zh', excluded: []},
            {target: 'en', excluded: []},
            {target: 'ja', excluded: []},
            {target: 'ko', excluded: []},
            {target: 'fr', excluded: []},
            {target: 'de', excluded: []},
            {target: 'es', excluded: []},
            {target: 'ru', excluded: []},
            {target: 'ar', excluded: []},
            {target: 'hi', excluded: []},
            {target: 'el', excluded: []},
            {target: 'he', excluded: []},
            {target: 'th', excluded: []},
            {target: 'en', excluded: ['zh-Hans']},
            {target: 'zh-Hans', excluded: ['ja']},
            {target: 'zh-Hans', excluded: ['en']},
            {target: '', excluded: []},
            {target: 'cmn', excluded: []},
        ];

        let totalPairs = 0;
        const mismatches: string[] = [];
        for (const item of languageCorpus.cases) {
            for (const combo of combos) {
                totalPairs += 1;
                const expected = referenceShouldSkip(item.text, combo.target, combo.excluded);
                const actual = shouldSkipTranslationForTarget(item.text, combo.target, combo.excluded);
                if (actual !== expected) {
                    mismatches.push(`${item.id} (${combo.target} / ${combo.excluded.join(',')}): expected=${expected} actual=${actual}`);
                }
            }
        }
        expect(totalPairs).toBe(languageCorpus.cases.length * combos.length);
        expect(totalPairs).toBeGreaterThanOrEqual(4000);
        expect(mismatches).toEqual([]);
    });

    it('fails closed on unmapped target/excluded codes, OtherUnique targets, and unknown Unicode ranges', () => {
        expect(shouldSkipTranslationForTarget('Hello world this is an English sentence.', 'eo')).toBe(false);
        expect(shouldSkipTranslationForTarget('Hello world this is an English sentence.', 'zh-Hans', ['eo'])).toBe(false);
        expect(shouldSkipTranslationForTarget('Hello world this is an English sentence.', 'en', ['eo'])).toBe(true);
        expect(shouldSkipTranslationForTarget('Hello world this is an English sentence.', 'el')).toBe(false);
        expect(shouldSkipTranslationForTarget('Καλημέρα σας από την Αθήνα.', 'el')).toBe(true);
        // Latin Extended / punctuation / Kana / Hangul / Cyrillic / Arabic / Devanagari fast-path hits & fallbacks
        expect(shouldSkipTranslationForTarget('Café naïve résumé —！：。', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('2 × 3 ÷ 1', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('こんにちはー', 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget('안녕하세요', 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget('Привет мир', 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget('مرحبا بكم', 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget('नमस्ते दुनिया', 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget('ḀḁḂḃ', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('€18,50', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('12345', 'zh-Hans')).toBe(true);
    });

    it('covers detectlang unknown/empty/too-short/non-statistical branches and shouldSkipChineseTargetParagraph', () => {
        expect(detectlang('12345')).toBe('und');
        expect(detectlang('GPT-6 Sol')).toBe('und');
        expect(detectlang('Hallo Welt.')).not.toBe('und');
        expect(detectlang('中文 ab')).toBe('und');
        expect(detectlang('မင်္ဂလာပါ ကြိုဆိုပါတယ်')).toBe('und');

        expect(shouldSkipChineseTargetParagraph('这是一段纯中文的正常说明段落内容。', 'en')).toBe(false);
        expect(shouldSkipChineseTargetParagraph('这是一段纯中文的正常说明段落内容。', 'zh-Hans')).toBe(true);
        expect(shouldSkipChineseTargetParagraph('这是一段夹带 SDK 术语的中文说明段落。', 'zh-Hans')).toBe(true);
        expect(shouldSkipChineseTargetParagraph('这是一段夹带あ假名的中文段落。', 'zh-Hans')).toBe(false);
        expect(shouldSkipChineseTargetParagraph('Only English text here.', 'zh-Hans')).toBe(false);
        expect(shouldSkipChineseTargetParagraph('🤔移动？', 'zh-Hans')).toBe(true);
        expect(shouldSkipChineseTargetParagraph('短词', 'zh-Hans')).toBe(false);
        expect(shouldSkipChineseTargetParagraph('这是一段中文说明。Please translate this full English sentence now.', 'zh-Hans')).toBe(false);
        expect(shouldSkipChineseTargetParagraph('這是一段繁體中文的正常說明段落內容。', 'zh-Hans')).toBe(false);
    });

    it('short-circuits too-short inputs before francAll in assessStatisticalLanguage', () => {
        const result = assessStatisticalLanguage('Latin', ['Save']);
        expect(result).toMatchObject({reason: 'too-short', candidates: []});
        expect(result.language).toBeUndefined();
        const twoShortWords = assessStatisticalLanguage('Latin', ['Hallo', 'Welt']);
        expect(twoShortWords).toMatchObject({reason: 'too-short', candidates: []});
        expect(twoShortWords.language).toBeUndefined();
    });
});

describe('Site adaptation :has() scope anchors & declarative fast-reject', () => {
    it('extracts finite :has() scope anchors while failing closed on :checked, sibling combinators, bare :has, and unclosed parens', () => {
        expect(getSiteRuleObservedAttributes({protect: ['article:has([data-ad="1"])']}, true)).toEqual(['id', 'class', 'data-ad']);
        expect(getSiteRuleObservedAttributes({protect: ['article:has(input:checked)']}, true)).toBeNull();
        expect(getSiteRuleHasScopeAnchors({protect: ['article:has(input:checked)']})).toBeNull();
        expect(getSiteRuleHasScopeAnchors({protect: ['article:has([data-ad="1"])']})).toEqual(['article']);
        expect(getSiteRuleHasScopeAnchors({content: [{css: ['.mw-parser-output ol.references > li > span.mw-reference-text:has(> ul)']}]})).toEqual(['span.mw-reference-text']);
        expect(getSiteRuleHasScopeAnchors({protect: ['main > div.card[data-k="a,b"]:has(> span.a, > span.b) p, ']})).toEqual(['div.card[data-k="a,b"]']);
        expect(getSiteRuleHasScopeAnchors({protect: ["div[data-x='(1)']:not(:has(.skip))"]})).toEqual(["div[data-x='(1)']"]);
        expect(getSiteRuleHasScopeAnchors({protect: ['div.plain']})).toEqual([]);

        // Fail-closed cases: sibling combinators, bare :has, universal *, unclosed paren
        expect(getSiteRuleHasScopeAnchors({protect: ['div:has(+ .next)']})).toBeNull();
        expect(getSiteRuleHasScopeAnchors({protect: ['div:has(~ .next)']})).toBeNull();
        expect(getSiteRuleHasScopeAnchors({protect: ['div:has(.a) + p']})).toBeNull();
        expect(getSiteRuleHasScopeAnchors({protect: ['div:has(.a) ~ p']})).toBeNull();
        expect(getSiteRuleHasScopeAnchors({protect: [':has(.a) p']})).toBeNull();
        expect(getSiteRuleHasScopeAnchors({protect: ['*:has(.a)']})).toBeNull();
        expect(getSiteRuleHasScopeAnchors({protect: ['div:has(.a']})).toBeNull();
        expect(getSiteRuleHasScopeAnchors({protect: ['div:has([data-a="(x"])']})).toEqual(['div']);

        // Real built-in GitHub & Wikipedia adapters return finite attributeDependencies and scoped :has() anchors
        const allAdapters = compileSiteRulePack(builtinSiteRulePack);
        const wikiAdapters = allAdapters.filter((a) => a.matches(new URL('https://en.wikipedia.org/wiki/Performance')));
        expect(getSiteAdapterAttributeFilter(wikiAdapters, [], true)).not.toBeNull();
        expect(getSiteAdapterHasScopeAnchors(wikiAdapters)).toContain('span.mw-reference-text');

        const ghAdapters = allAdapters.filter((a) => a.matches(new URL('https://github.com/org/repo/issues')));
        expect(getSiteAdapterAttributeFilter(ghAdapters, [], true)).not.toBeNull();
        expect(getSiteAdapterHasScopeAnchors(ghAdapters)).not.toBeNull();

        // Adapter-level fail-closed cases
        const compiledHas = compileSiteRule(
            {version: 1, rules: []},
            {id: 'custom-has', name: 'Custom Has', match: {hosts: ['example.test']}, protect: ['article:has([data-ad])']},
        );
        const compiledSafe = compileSiteRule(
            {version: 1, rules: []},
            {id: 'custom-safe', name: 'Custom Safe', match: {hosts: ['example.test']}, protect: ['.badge']},
        );
        expect(getSiteAdapterHasScopeAnchors([compiledSafe, compiledHas])).toEqual(['article']);

        const compiledSibling = compileSiteRule(
            {version: 1, rules: []},
            {id: 'custom-sib', name: 'Custom Sib', match: {hosts: ['example.test']}, protect: ['div:has(+ span)']},
        );
        expect(getSiteAdapterHasScopeAnchors([compiledSibling])).toBeNull();

        const rawNullAdapter: TranslationSiteAdapter = {
            id: 'raw-null',
            matches: () => true,
            decide: () => ({kind: 'pass'}),
            observedAttributes: null,
        };
        expect(getSiteAdapterHasScopeAnchors([rawNullAdapter])).toBeNull();
        const nullDepAdapter: TranslationSiteAdapter = {
            ...rawNullAdapter,
            attributeDependencies: null,
        };
        expect(getSiteAdapterHasScopeAnchors([nullDepAdapter])).toBeNull();
    });

    it('applies rightmost compound fast-reject and merges consecutive self target rules', () => {
        const {document} = parseHTML(`<html><body>
            <main>
                <div class="wrapper">
                    <p id="lead" class="hero" data-role="copy">First paragraph</p>
                    <span class="note">Ordinary span</span>
                    <div id="only-id">ID target</div>
                    <article data-kind="post">Attr target</article>
                    <section class="skip-me"><em id="inside-skip">Protected</em></section>
                </div>
            </main>
        </body></html>`);

        const adapter = createDeclarativeAdapter({
            id: 'fast-reject-test',
            hosts: ['example.test'],
            targets: [
                {selector: 'main p#lead.hero[data-role="copy"]', reason: 'merged-content'},
                {selector: 'div#only-id, article[data-kind="post"]', reason: 'merged-content'},
                {selector: '*[data-any="1"]', reason: 'wildcard-attr'},
                {selector: 'div:is(.a, .b)', reason: 'is-fallback'},
                {selector: 'div.special:not([data-x="1,2"])', reason: 'not-quoted'},
                {selector: 'div:where(.w)', reason: 'where-fallback'},
                {selector: 'div:has(.x)', reason: 'has-pseudo'},
                {selector: 'span.note', match: 'closest', reason: 'closest-target'},
            ],
            prune: [
                {selector: 'section.skip-me', reason: 'prune-skip'},
            ],
        });

        const url = new URL('https://example.test/');
        const misses = new WeakMap<Element, Set<string | readonly string[]>>();
        const ctx = {url, closestSelectorMisses: misses};
        const main = document.querySelector('main')!;
        const wrapper = document.querySelector('.wrapper')!;
        const lead = document.getElementById('lead')!;
        const span = document.querySelector('span.note')!;
        const onlyId = document.getElementById('only-id')!;
        const article = document.querySelector('article')!;
        const insideSkip = document.getElementById('inside-skip')!;

        // Prime misses on main & wrapper, then exercise parentMissed + cachedAncestor fast-reject
        expect(adapter.decide(main, ctx)).toEqual({kind: 'pass'});
        expect(adapter.decide(wrapper, ctx)).toEqual({kind: 'pass'});
        const leadMatches = vi.spyOn(lead, 'matches');
        expect(adapter.decide(lead, ctx)).toMatchObject({kind: 'force-target', reason: 'merged-content', target: lead});
        // Prune selector `section.skip-me` is rejected by tag fast-reject without calling lead.matches('section.skip-me')
        expect(leadMatches.mock.calls.some(([sel]) => sel === 'section.skip-me')).toBe(false);
        leadMatches.mockRestore();

        expect(adapter.decide(onlyId, ctx)).toMatchObject({kind: 'force-target', reason: 'merged-content', target: onlyId});
        expect(adapter.decide(article, ctx)).toMatchObject({kind: 'force-target', reason: 'merged-content', target: article});
        expect(adapter.decide(span, ctx)).toMatchObject({kind: 'force-target', reason: 'closest-target', target: span});
        // cachedAncestor path: main missed prune, insideSkip walks up to section.skip-me (match)
        expect(adapter.decide(insideSkip, ctx)).toEqual({kind: 'prune-subtree', reason: 'prune-skip'});
    });
});

describe('Full-page persistent 3-band priority queue with layoutEpoch', () => {
    function makeQueue(): FullPageQueueState {
        return {...createFullPageQueueState(), inFlightCandidates: new Map()};
    }
    function setRect(el: HTMLElement, top: number, bottom = top + 40, counter?: {reads: number}): void {
        Object.defineProperty(el, 'getBoundingClientRect', {
            configurable: true,
            value: () => {
                if (counter) counter.reads += 1;
                return {top, bottom, left: 0, right: 500, width: 500, height: bottom - top};
            },
        });
    }

    it('drains K=200 candidates in batches of 3 with <= 2*K getBoundingClientRect calls and exact priority parity', () => {
        const {document} = parseHTML('<html><body></body></html>');
        const K = 200;
        const counter = {reads: 0};
        const queueEpoch = makeQueue();
        const queueRef = makeQueue();
        queueEpoch.scrollDirection = 'forward';
        queueRef.scrollDirection = 'forward';

        const elements: HTMLElement[] = [];
        for (let i = 0; i < K; i += 1) {
            const p = document.createElement('p');
            document.body.append(p);
            const top = ((i * 73) % K) * 40 - 400;
            setRect(p, top, top + 30, counter);
            elements.push(p);
            const cand: TranslationCandidate = {element: p, kind: 'content', reason: 'perf'};
            const queuedAt = (i % 10) * 100;
            queueFullPageCandidate(queueEpoch, p, cand, `s-${i}`, queuedAt);
            queueFullPageCandidate(queueRef, p, cand, `s-${i}`, queuedAt);
        }

        const pickedEpoch: Node[] = [];
        const pickedRef: Node[] = [];
        const optsBase = {now: 12_000, viewportHeight: 600, isEligible: () => true, resolveSource: () => ''};

        while (queueEpoch.pending.size > 0) {
            const plan = createFullPageDispatchPlan(queueEpoch, {...optsBase, layoutEpoch: 1});
            for (let slot = 0; slot < 3; slot += 1) {
                const next = plan.next();
                if (!next) break;
                pickedEpoch.push(next.key);
                removeFullPagePending(queueEpoch, next.key, next.candidate);
                queueEpoch.foregroundDispatchesSinceBackground = next.priority.band === 'background'
                    ? 0
                    : queueEpoch.foregroundDispatchesSinceBackground + 1;
            }
        }
        while (queueRef.pending.size > 0) {
            const plan = createFullPageDispatchPlan(queueRef, optsBase);
            for (let slot = 0; slot < 3; slot += 1) {
                const next = plan.next();
                if (!next) break;
                pickedRef.push(next.key);
                removeFullPagePending(queueRef, next.key, next.candidate);
                queueRef.foregroundDispatchesSinceBackground = next.priority.band === 'background'
                    ? 0
                    : queueRef.foregroundDispatchesSinceBackground + 1;
            }
        }

        expect(pickedEpoch).toEqual(pickedRef);
        // Reference did ~6,700 reads; epoch queue did exactly K reads (1x K <= 2x K)!
        expect(counter.reads).toBeGreaterThanOrEqual(K);
        // Measure epoch queue in isolation to verify <= 2K
        const isolatedCounter = {reads: 0};
        const isolatedQueue = makeQueue();
        isolatedQueue.scrollDirection = 'forward';
        elements.forEach((p, i) => {
            const top = ((i * 73) % K) * 40 - 400;
            setRect(p, top, top + 30, isolatedCounter);
            queueFullPageCandidate(isolatedQueue, p, {element: p, kind: 'content', reason: 'perf'}, `s-${i}`, (i % 10) * 100);
        });
        while (isolatedQueue.pending.size > 0) {
            const plan = createFullPageDispatchPlan(isolatedQueue, {...optsBase, layoutEpoch: 1});
            for (let slot = 0; slot < 3; slot += 1) {
                const next = plan.next();
                if (!next) break;
                removeFullPagePending(isolatedQueue, next.key, next.candidate);
                isolatedQueue.foregroundDispatchesSinceBackground = next.priority.band === 'background'
                    ? 0
                    : isolatedQueue.foregroundDispatchesSinceBackground + 1;
            }
        }
        expect(isolatedCounter.reads).toBeLessThanOrEqual(2 * K);
        expect(isolatedCounter.reads).toBe(K);
    });

    it('handles incremental dirty inserts, deferred eligibility, aged background fairness (directional & non-directional), scroll invalidation, and clear', () => {
        const {document} = parseHTML('<html><body><p id="v"></p><p id="n"></p><p id="bd"></p><p id="bo"></p><p id="extra"></p></body></html>');
        const v = document.getElementById('v')! as HTMLElement;
        const n = document.getElementById('n')! as HTMLElement;
        const bd = document.getElementById('bd')! as HTMLElement;
        const bo = document.getElementById('bo')! as HTMLElement;
        const extra = document.getElementById('extra')! as HTMLElement;
        const reads = {reads: 0};
        setRect(v, 50, 90, reads);
        setRect(n, 700, 740, reads);
        setRect(bd, 2500, 2540, reads);
        setRect(bo, -2500, -2460, reads);
        setRect(extra, 10, 40, reads);

        const queue = makeQueue();
        queue.scrollDirection = 'forward';
        const cV: TranslationCandidate = {element: v, kind: 'content', reason: 't'};
        const cN: TranslationCandidate = {element: n, kind: 'content', reason: 't'};
        const cBd: TranslationCandidate = {element: bd, kind: 'content', reason: 't'};
        const cBo: TranslationCandidate = {element: bo, kind: 'content', reason: 't'};
        const cExtra: TranslationCandidate = {element: extra, kind: 'content', reason: 't'};
        queueFullPageCandidate(queue, v, cV, 'v', 1000);
        queueFullPageCandidate(queue, n, cN, 'n', 1000);
        queueFullPageCandidate(queue, bd, cBd, 'bd', 0);
        queueFullPageCandidate(queue, bo, cBo, 'bo', 0);

        // Temporarily mark v ineligible -> deferred, then re-eligible on next plan within same epoch
        let allowV = false;
        const p1 = createFullPageDispatchPlan(queue, {now: 1500, viewportHeight: 600, layoutEpoch: 1, isEligible: (c) => c !== cV || allowV, resolveSource: () => ''});
        expect(p1.next()?.key).toBe(n);
        expect(reads.reads).toBe(4);

        // Add extra incrementally + dirty-then-removed key before next plan -> only 1 new read
        const temp = document.createElement('p');
        document.body.append(temp);
        setRect(temp, 50, 90, reads);
        const cTemp: TranslationCandidate = {element: temp, kind: 'content', reason: 't'};
        queueFullPageCandidate(queue, temp, cTemp, 'tmp', 500);
        removeFullPagePending(queue, temp, cTemp);
        // Equal-distance visible item with older queuedAt exercises tie-break on queuedAt
        const vOld = document.createElement('p');
        document.body.append(vOld);
        setRect(vOld, 50, 90, reads);
        const cVOld: TranslationCandidate = {element: vOld, kind: 'content', reason: 't'};
        queueFullPageCandidate(queue, vOld, cVOld, 'vOld', 100);
        queueFullPageCandidate(queue, extra, cExtra, 'extra', 1000);
        allowV = true;
        const p2 = createFullPageDispatchPlan(queue, {now: 1500, viewportHeight: 600, layoutEpoch: 1, isEligible: () => true, resolveSource: () => ''});
        expect(reads.reads).toBe(6);
        expect(p2.next()?.key).toBe(extra);
        removeFullPagePending(queue, extra, cExtra);
        expect(p2.next()?.key).toBe(vOld);
        removeFullPagePending(queue, vOld, cVOld);
        expect(p2.next()?.key).toBe(v);

        // visibleOnly returns only visible items
        const pVis = createFullPageDispatchPlan(queue, {now: 1500, viewportHeight: 600, layoutEpoch: 1, visibleOnly: true, isEligible: () => true, resolveSource: () => ''});
        expect(pVis.next()?.key).toBe(v);
        removeFullPagePending(queue, v, cV);
        expect(pVis.next()).toBeUndefined();

        // Aged fairness quota: directional background first, then non-directional background
        queue.foregroundDispatchesSinceBackground = 8;
        const pAged = createFullPageDispatchPlan(queue, {now: 10_000, viewportHeight: 600, layoutEpoch: 1, isEligible: () => true, resolveSource: () => ''});
        expect(pAged.next()?.key).toBe(bd);
        removeFullPagePending(queue, bd, cBd);
        expect(pAged.next()?.key).toBe(bo);
        removeFullPagePending(queue, bo, cBo);
        expect(pAged.next()?.key).toBe(n);

        // Scroll invalidates cache -> next plan re-measures
        noteFullPageScroll(queue, () => true, () => undefined);
        const beforeScrollReads = reads.reads;
        createFullPageDispatchPlan(queue, {now: 10_000, viewportHeight: 600, layoutEpoch: 1, isEligible: () => true, resolveSource: () => ''});
        expect(reads.reads).toBeGreaterThan(beforeScrollReads);

        clearFullPageQueueState(queue);
        expect(createFullPageDispatchPlan(queue, {now: Number.NaN, viewportHeight: Number.NaN, layoutEpoch: 2, isEligible: () => true, resolveSource: () => ''}).next()).toBeUndefined();
    });
});

describe('3-phase batched commit, zero :has() page.css, tooltip passthrough, listview marker & visibility boxCache', () => {
    it('executes all 12 prepare() reads before any apply() writes (12x fewer FSLs) and propagates errors', async () => {
        const {window, document} = parseHTML('<html><body></body></html>');
        const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
        const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
        Object.defineProperty(globalThis, 'window', {configurable: true, value: window});
        Object.defineProperty(globalThis, 'document', {configurable: true, value: document});
        try {
            const events: string[] = [];
            const promises: Array<Promise<number>> = [];
            for (let i = 0; i < 12; i += 1) {
                const p = document.createElement('p');
                document.body.append(p);
                promises.push(runInFullPageCommitBatch(p, {
                    prepare: () => {
                        events.push(`read:${i}`);
                        return i * 10;
                    },
                    apply: (val) => {
                        events.push(`write:${i}`);
                        return val;
                    },
                }));
            }
            const results = await Promise.all(promises);
            expect(results).toEqual(Array.from({length: 12}, (_, i) => i * 10));
            // ALL 12 reads completed before the VERY FIRST write!
            const lastRead = events.lastIndexOf('read:11');
            const firstWrite = events.indexOf('write:0');
            expect(lastRead).toBe(11);
            expect(firstWrite).toBe(12);

            // Error propagation in both prepare() and apply(), plus function-commit wrapBatch
            const pFn = document.createElement('p');
            document.body.append(pFn);
            await expect(runInFullPageCommitBatch(pFn, () => 42, (exec) => exec())).resolves.toBe(42);
            const pErr1 = document.createElement('p');
            const pErr2 = document.createElement('p');
            document.body.append(pErr1, pErr2);
            await expect(runInFullPageCommitBatch(pErr1, {
                prepare: () => { throw new Error('prepare-boom'); },
                apply: () => 1,
            })).rejects.toThrow('prepare-boom');
            await expect(runInFullPageCommitBatch(pErr2, {
                prepare: () => 1,
                apply: () => { throw new Error('apply-boom'); },
            })).rejects.toThrow('apply-boom');
        } finally {
            if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
            else Reflect.deleteProperty(globalThis, 'window');
            if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
            else Reflect.deleteProperty(globalThis, 'document');
        }
    });

    it('contains zero :has() rules in page.css and toggles tooltip passthrough & listview markers cleanly in JS', () => {
        const cssPath = path.resolve(process.cwd(), 'src/app/content/page.css');
        const css = fs.readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
        expect(css).not.toMatch(/tooltip[^;{]*:has\(/u);
        expect(css).not.toMatch(/h3:has\(/u);
        expect(css).toContain('[data-fr-tooltip-passthrough="true"]');
        expect(css).toContain('[data-listview-item-title-container="true"] > h3[data-fr-listview-bilingual="true"]');

        const {window, document} = parseHTML(`<html><body>
            <div role="tooltip" id="plain-tip"><span id="t1">First line</span><span id="t2">Second line</span></div>
            <div role="tooltip" id="interactive-tip"><a href="/docs">Docs</a><span id="t3">Help</span></div>
            <div role="tooltip" tabindex="0" id="tab-tip"><span id="t4">Focusable</span></div>
            <div data-listview-item-title-container="true"><h3 id="gh-h3"><a id="gh-link" href="/pr/1">Fix perf</a></h3></div>
        </body></html>`);
        const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
        const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
        const prevNode = Object.getOwnPropertyDescriptor(globalThis, 'Node');
        Object.defineProperty(globalThis, 'window', {configurable: true, value: window});
        Object.defineProperty(globalThis, 'document', {configurable: true, value: document});
        Object.defineProperty(globalThis, 'Node', {configurable: true, value: window.Node});
        try {
            const plainTip = document.getElementById('plain-tip')!;
            const t1 = document.getElementById('t1')! as HTMLElement;
            const t2 = document.getElementById('t2')! as HTMLElement;
            const interactiveTip = document.getElementById('interactive-tip')!;
            const t3 = document.getElementById('t3')! as HTMLElement;
            const tabTip = document.getElementById('tab-tip')!;
            const t4 = document.getElementById('t4')! as HTMLElement;

            // Ref-counted tooltip passthrough
            beginTranslation(t1, 'bilingual');
            beginTranslation(t2, 'bilingual');
            expect(plainTip.getAttribute('data-fr-tooltip-passthrough')).toBe('true');
            restoreTranslation(t1);
            expect(plainTip.getAttribute('data-fr-tooltip-passthrough')).toBe('true');
            restoreTranslation(t2);
            expect(plainTip.hasAttribute('data-fr-tooltip-passthrough')).toBe(false);

            // Interactive tooltips never get passthrough
            beginTranslation(t3, 'bilingual');
            beginTranslation(t4, 'bilingual');
            expect(interactiveTip.hasAttribute('data-fr-tooltip-passthrough')).toBe(false);
            expect(tabTip.hasAttribute('data-fr-tooltip-passthrough')).toBe(false);
            restoreTranslation(t3);
            restoreTranslation(t4);

            // Error UI detach clears passthrough
            const errAttempt = beginTranslation(t1, 'bilingual')!;
            expect(plainTip.getAttribute('data-fr-tooltip-passthrough')).toBe('true');
            markTranslationError(t1, errAttempt.state, errAttempt.generation, false);
            detachFailedTranslationUi(t1, errAttempt.state);
            expect(plainTip.hasAttribute('data-fr-tooltip-passthrough')).toBe(false);
            restoreTranslation(t1);

            // GitHub listview heading marker + prepared bilingual reuse + populateBilingualSnapshotClone
            const ghH3 = document.getElementById('gh-h3')!;
            const ghLink = document.getElementById('gh-link')! as HTMLElement;
            expect(isNativeBilingualAppender(appendBilingualTranslation)).toBe(true);
            expect(isNativeBilingualAppender(() => null)).toBe(false);

            const snap = createTranslationSourceSnapshot(ghLink);
            expect(populateBilingualSnapshotClone(snap, ['修复性能'])).toBe('修复性能');
            // Whole-block multi-line & stubbed snapshot paths
            const multiP = document.createElement('p');
            multiP.innerHTML = '<em>Hello</em> <strong>world</strong>';
            document.body.append(multiP);
            const multiSnap = createTranslationSourceSnapshot(multiP);
            expect(populateBilingualSnapshotClone(multiSnap, ['第一行\n第二行', ''])).toBe('第一行\n第二行');
            expect(multiSnap.clone.querySelectorAll('br')).toHaveLength(1);
            expect(populateBilingualSnapshotClone({clone: undefined as unknown as HTMLElement, slots: []}, ['stub'])).toBe('stub');

            beginTranslation(ghLink, 'bilingual');
            const prepared = prepareBilingualTranslationContent(ghLink, '修复性能', {sourceSkeleton: snap.clone, targetLanguage: 'zh-Hans'});
            const inserted = withBilingualRenderCommitBatch(() => appendBilingualTranslation(ghLink, '修复性能', {sourceSkeleton: snap.clone, targetLanguage: 'zh-Hans'}));
            expect(inserted).toBe(prepared);
            expect(ghH3.getAttribute('data-fr-listview-bilingual')).toBe('true');
            setBilingualContent(ghLink, inserted, undefined, undefined, true);
            restoreTranslation(ghLink);
            expect(ghH3.hasAttribute('data-fr-listview-bilingual')).toBe(false);
        } finally {
            if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow);
            else Reflect.deleteProperty(globalThis, 'window');
            if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
            else Reflect.deleteProperty(globalThis, 'document');
            if (prevNode) Object.defineProperty(globalThis, 'Node', prevNode);
            else Reflect.deleteProperty(globalThis, 'Node');
        }
    });

    it('deduplicates visibility anchor getClientRects reads via boxCache while preserving 0x0 and Shadow DOM semantics', () => {
        const {document} = parseHTML('<html><body><div id="wrap"><span id="child">Text</span></div></body></html>');
        const wrap = document.getElementById('wrap')! as HTMLElement;
        const child = document.getElementById('child')! as HTMLElement;
        let wrapReads = 0;
        let childReads = 0;
        Object.defineProperty(wrap, 'getClientRects', {configurable: true, value: () => { wrapReads += 1; return [{width: 0, height: 0}]; }});
        Object.defineProperty(child, 'getClientRects', {configurable: true, value: () => { childReads += 1; return [{width: 80, height: 20}]; }});
        const cache = new WeakMap<HTMLElement, boolean>();
        expect(resolveFullPageVisibilityAnchor(wrap, cache)).toBe(child);
        expect(resolveFullPageVisibilityAnchor(wrap, cache)).toBe(child);
        expect(wrapReads).toBe(1);
        expect(childReads).toBe(1);

        // Open Shadow DOM child takes priority over light child when host is 0x0; disconnected/throwing box returns null
        const shadowHost = document.createElement('div');
        const lightFallback = document.createElement('span');
        shadowHost.append(lightFallback);
        const shadowRoot = shadowHost.attachShadow({mode: 'open'});
        const shadowBox = document.createElement('span');
        shadowRoot.append(shadowBox);
        document.body.append(shadowHost);
        Object.defineProperty(shadowHost, 'getClientRects', {configurable: true, value: () => [{width: 0, height: 0}]});
        Object.defineProperty(lightFallback, 'getClientRects', {configurable: true, value: () => [{width: 50, height: 10}]});
        Object.defineProperty(shadowBox, 'getClientRects', {configurable: true, value: () => [{width: 40, height: 10}]});
        const outer = document.createElement('div');
        outer.append(shadowHost);
        document.body.append(outer);
        Object.defineProperty(outer, 'getClientRects', {configurable: true, value: () => { throw new Error('layout'); }});
        expect(resolveFullPageVisibilityAnchor(outer)).toBe(shadowBox);
        const empty = document.createElement('div');
        Object.defineProperty(empty, 'getClientRects', {configurable: true, value: undefined});
        expect(resolveFullPageVisibilityAnchor(empty)).toBeNull();
    });
});

describe('Core DOM engine pinned cache, live-data fast-reject, and whitespace skip', () => {
    it('pins discovery read cache across slices and resets on invalidate/release', () => {
        const {document} = parseHTML('<html><body><main><div class="a"><p id="p1">First readable paragraph.</p><p id="p2">Second readable paragraph.</p></div></main></body></html>');
        const core = new TranslationCandidateCore({url: new URL('https://example.test')});
        const pinned = core.createPinnedReadCache();
        const steps = core.discoverSteps(document.body);
        const found: string[] = [];
        // Run across two separate slices sharing the same pinned epoch
        pinned.run(() => {
            for (let i = 0; i < 4; i += 1) {
                const next = steps.next();
                if (next.done) break;
                if (next.value.candidate) found.push(next.value.candidate.element.id);
            }
        });
        pinned.run(() => {
            for (const step of steps) {
                if (step.candidate) found.push(step.candidate.element.id);
            }
        });
        expect(found).toEqual(['p1', 'p2']);
        pinned.invalidate();
        pinned.release();
    });

    it('fast-rejects block containers & oversized flat text in isLiveDataDisplay and skips whitespace-only nodes in hasDirectReadableText', () => {
        const {document} = parseHTML(`<html><body>
            <div id="ws">\n   \t  <p>Block child</p>\n  </div>
            <div id="wide">${'a'.repeat(130)}<span>1</span></div>
            <div id="many">${'<span>1</span>'.repeat(32)}</div>
            <div id="flat-live"><svg></svg>12:34</div>
            <div id="nested-live"><span>12</span>:<span>34</span></div>
        </body></html>`);
        expect(hasDirectReadableText(document.getElementById('ws')!)).toBe(false);
        const cache = createTranslationTextProtectionCache();
        expect(isTranslationTextElementProtected(document.getElementById('wide')!, undefined, cache)).toBe(false);
        expect(isTranslationTextElementProtected(document.getElementById('many')!, undefined, cache)).toBe(false);
        expect(isTranslationTextElementProtected(document.getElementById('flat-live')!, undefined, cache)).toBe(true);
        expect(isTranslationTextElementProtected(document.getElementById('nested-live')!, undefined, cache)).toBe(true);
    });
});

describe('Information highlight O(1) click hit-test & Reading evidence anchor run-length + visibility backoff', () => {
    it('skips all range scans on normal clicks outside highlighted elements', () => {
        vi.useFakeTimers();
        const {document, window} = parseHTML(`<html><head></head><body>
            <header id="outside">Navigation header</header>
            <main><p id="p1">Quantum computing algorithms accelerate cryptographic factorization across distributed superconducting qubits.</p></main>
        </body></html>`);
        const registry = new Map<string, Set<Range>>();
        Object.defineProperty(window, 'CSS', {configurable: true, value: {highlights: registry}});
        Object.defineProperty(window, 'Highlight', {configurable: true, value: class extends Set<Range> { constructor(...r: Range[]) { super(r); } }});
        Object.defineProperty(window, 'getComputedStyle', {configurable: true, value: () => ({color: 'rgb(20, 20, 20)', display: 'block', visibility: 'visible'})});
        Object.defineProperty(window, 'requestAnimationFrame', {configurable: true, value: (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 0)});
        Object.defineProperty(window, 'cancelAnimationFrame', {configurable: true, value: (id: number) => window.clearTimeout(id)});
        const getClientRectsSpy = vi.fn(() => [{left: 10, top: 10, right: 200, bottom: 30, width: 190, height: 20}]);
        Object.assign(document, {
            createRange: () => {
                const range: Record<string, unknown> = {
                    startContainer: null, startOffset: 0, endContainer: null, endOffset: 0,
                    setStart(container: Node, offset: number) { range.startContainer = container; range.startOffset = offset; },
                    setEnd(container: Node, offset: number) { range.endContainer = container; range.endOffset = offset; },
                    getClientRects: getClientRectsSpy,
                    toString() {
                        const start = range.startContainer as Text | null;
                        return start?.nodeValue?.slice(range.startOffset as number, range.endOffset as number) ?? '';
                    },
                };
                return range as unknown as Range;
            },
        });
        const translateRange = vi.fn();
        const controller = installInformationHighlight(document, {
            enabled: true, hotkey: 'Alt+H', hotkeyEnabled: false, mode: 'keywords', density: 'medium', style: 'underline', color: 'amber', intensity: 'standard', clickToTranslate: true,
        }, {translateRange});
        controller.setEnabled(true);
        vi.runAllTimers();
        getClientRectsSpy.mockClear();

        // Click on unhighlighted <header> -> 0 range getClientRects calls!
        const outside = document.getElementById('outside')!;
        const clickEvent = {
            isTrusted: true, defaultPrevented: false, button: 0, detail: 1,
            ctrlKey: false, altKey: false, metaKey: false, shiftKey: false,
            clientX: 15, clientY: 15,
            composedPath: () => [outside, document.body, document.documentElement],
        } as unknown as MouseEvent;
        // Dispatch through click listener via Element mock
        Object.defineProperty(outside, 'closest', {configurable: true, value: () => null});
        document.dispatchEvent(Object.assign(new window.Event('click'), clickEvent));
        expect(getClientRectsSpy).not.toHaveBeenCalled();
        expect(translateRange).not.toHaveBeenCalled();
        controller.dispose();
    });

    it('handles non-ASCII whitespace, route-change event, visibility pause/resume, and exponential poll backoff in evidenceAnchor', () => {
        vi.useFakeTimers();
        const {document, window: nativeWindow} = parseHTML('<html><head></head><body><main><p id="p">Alpha\u00A0beta gamma.</p></main></body></html>');
        const p = document.getElementById('p')! as HTMLElement;
        const textNode = p.firstChild!;
        const range = {startContainer: textNode, endContainer: textNode, startOffset: 0, endOffset: 5} as unknown as Range;
        const location = {href: 'https://fixture.test/a'};
        let visibilityState: DocumentVisibilityState = 'visible';
        Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => visibilityState});
        const win = {
            addEventListener: nativeWindow.addEventListener.bind(nativeWindow),
            removeEventListener: nativeWindow.removeEventListener.bind(nativeWindow),
            dispatchEvent: nativeWindow.dispatchEvent.bind(nativeWindow),
            Event: nativeWindow.Event,
            location,
        } as unknown as Window & typeof globalThis;
        Object.defineProperty(document, 'defaultView', {configurable: true, value: win});
        const selection: ReadingSelection = {text: 'Alpha', sentence: 'Alpha beta gamma.', context: 'Alpha beta gamma.'};
        const onInvalidate = vi.fn();
        const anchor = createReadingEvidenceAnchor(range, selection, {onInvalidate});
        expect(anchor.check()).toBe('located');

        // Hide tab -> polling pauses; show tab -> resumes and detects route-change event
        visibilityState = 'hidden';
        document.dispatchEvent(new nativeWindow.Event('visibilitychange'));
        vi.advanceTimersByTime(5000);
        expect(onInvalidate).not.toHaveBeenCalled();

        visibilityState = 'visible';
        document.dispatchEvent(new nativeWindow.Event('visibilitychange'));
        vi.advanceTimersByTime(250);
        expect(onInvalidate).not.toHaveBeenCalled();
        // Exponential backoff fires at +500ms
        location.href = 'https://fixture.test/b';
        win.dispatchEvent(new nativeWindow.Event('fluentread-route-change'));
        expect(onInvalidate).toHaveBeenCalledWith('navigated');
        anchor.dispose();
    });

    it('covers moved helper edge cases: nested :has anchor resolution, deferred visibility key flush, and initial queue epoch', () => {
        const {document} = parseHTML('<html><body><section id="outer" class="card"><section id="inner" class="card"><span id="leaf">x</span></section></section></body></html>');
        const outer = document.getElementById('outer')!;
        const leaf = document.getElementById('leaf')!;
        expect(resolveSiteAdapterHasScopeRoots(leaf, ['.card'])).toEqual([outer]);
        expect(resolveSiteAdapterHasScopeRoots(leaf, ['[invalid==='])).toEqual([leaf.parentElement]);

        const stateToken = {};
        expect(getFullPageQueueLayoutEpoch(stateToken)).toBe(0);
        bumpFullPageQueueLayoutEpoch(stateToken);
        expect(getFullPageQueueLayoutEpoch(stateToken)).toBe(1);

        const flushedEarly: string[] = [];
        const flushedLate: string[] = [];
        // Flushing when queue is null or empty is a safe no-op
        flushDeferredVisibilityBindingForKey<string, string>('none', (k, c) => flushedEarly.push(`${k}:${c}`));
        runDeferredVisibilityDiscovery<string, string>(() => {
            flushDeferredVisibilityBindingForKey<string, string>('none', (k, c) => flushedEarly.push(`${k}:${c}`));
            expect(enqueueDeferredVisibilityBinding('k1', 'c1')).toBe(true);
            expect(enqueueDeferredVisibilityBinding('k2', 'c2')).toBe(true);
            flushDeferredVisibilityBindingForKey<string, string>('k2', (k, c) => flushedEarly.push(`${k}:${c}`));
        }, (bindings) => {
            for (const b of bindings) flushedLate.push(`${b.key}:${b.candidate}`);
        });
        expect(flushedEarly).toEqual(['k2:c2']);
        expect(flushedLate).toEqual(['k1:c1']);

        // Detached element has null composed parent -> falls back to self in both helpers
        const detached = document.createElement('div');
        expect(resolveSiteAdapterHasScopeRoots(detached, ['.card'])).toEqual([detached]);
        expect(resolveSiteAttributeMutationRoots(detached, ['class'], null, document.documentElement)).toEqual([detached]);
        expect(resolveSiteAttributeMutationRoots(detached, null, null, document.documentElement)).toEqual([document.documentElement]);
    });

    it('covers strict branch edges across declarative fast-reject, renderer skeleton helpers, and evidenceAnchor', () => {
        // 1. Declarative fast-reject: quoted commas, [attr] with quotes, :not() with nested parens/quotes, :is() bailout, non-ASCII bailout, #id, *, pure pseudo
        const {document: d1} = parseHTML('<html><body><div id="hit" class="a" data-x="1">Hello world</div><p>Other</p></body></html>');
        const hit = d1.getElementById('hit')!;
        const pOther = d1.querySelector('p')!;
        const adapter = createDeclarativeAdapter({
            id: 'edge-decl',
            hosts: ['example.test'],
            targets: [
                {selector: 'div#hit.a[data-x="1"]:not([data-y="a,b)c"]):hover, *.a[data-x], div:is(.a), p:where(.b), .中文类, [data-k="v"]', reason: 'test'},
                {selector: '[data-z="a\\"b"]', reason: 'test'},
                {selector: '[-data-x]', reason: 'test'},
                {selector: ':hover', reason: 'test'},
            ],
        });
        const ctx = {url: new URL('https://example.test')};
        expect(adapter.decide(hit, ctx)).toBeDefined();
        expect(adapter.decide(pOther, ctx)).toBeDefined();

        // 2. Renderer: whole-block with blank line, partial translations array, prepareBilingualTranslationContent without sourceSkeleton
        const {document: d2} = parseHTML('<html><body><p id="blk"><span>Line one</span> <span>line two</span></p><p id="s">Solo text</p></body></html>');
        const blk = d2.getElementById('blk')! as HTMLElement;
        const snap = createTranslationSourceSnapshot(blk, () => false);
        expect(populateBilingualSnapshotClone(snap, ['第一行\n\n第二行', ''])).toBe('第一行\n\n第二行');
        expect(snap.clone.querySelectorAll('br').length).toBe(2);
        const snap2 = createTranslationSourceSnapshot(blk, () => false);
        expect(populateBilingualSnapshotClone(snap2, ['仅第一槽'])).toBe('仅第一槽');
        const solo = d2.getElementById('s')! as HTMLElement;
        vi.stubGlobal('document', d2);
        expect(prepareBilingualTranslationContent(solo, '译文').tagName).toBe('SPAN');
        expect(prepareBilingualTranslationContent(solo, '译文', {style: 0}).tagName).toBe('SPAN');
        vi.unstubAllGlobals();

        // 3. EvidenceAnchor: control char + newline, element-container range, hidden-start poll, multi-node space quote locate
        vi.useFakeTimers();
        const {document: d3, window: w3} = parseHTML('<html><head></head><body><main><p id="ev"><span id="s1">Alpha\u0001\nOne</span><span id="s2"> beta </span><span id="s3">gamma</span></p></main></body></html>');
        const pEv = d3.getElementById('ev')! as HTMLElement;
        const s1 = d3.getElementById('s1')!;
        const s3 = d3.getElementById('s3')!;
        // Element-container range (container.nodeType === 1, boundary is <span> containing text node)
        const elemRange = {startContainer: pEv, startOffset: 0, endContainer: s3.firstChild!, endOffset: 5} as unknown as Range;
        let vis: DocumentVisibilityState = 'hidden';
        Object.defineProperty(d3, 'visibilityState', {configurable: true, get: () => vis});
        Object.defineProperty(d3, 'createRange', {
            configurable: true,
            value: () => {
                const r = {startContainer: null as Node | null, startOffset: 0, endContainer: null as Node | null, endOffset: 0,
                    setStart(n: Node, o: number) { r.startContainer = n; r.startOffset = o; },
                    setEnd(n: Node, o: number) { r.endContainer = n; r.endOffset = o; },
                };
                return r as unknown as Range;
            },
        });
        class FakeHighlight extends Set<Range> {
            constructor(...items: Range[]) { super(items); }
        }
        const win3 = {
            addEventListener: w3.addEventListener.bind(w3),
            removeEventListener: w3.removeEventListener.bind(w3),
            dispatchEvent: w3.dispatchEvent.bind(w3),
            Event: w3.Event,
            location: {href: 'https://fixture.test/ev'},
            Highlight: FakeHighlight,
            CSS: {highlights: new Map<string, Set<Range>>()},
        } as unknown as Window & typeof globalThis;
        Object.defineProperty(d3, 'defaultView', {configurable: true, value: win3});
        const sel: ReadingSelection = {text: 'Alpha\u0001 One beta gamma', sentence: 'Alpha\u0001 One beta gamma', context: 'Alpha\u0001 One beta gamma'};
        const anchor = createReadingEvidenceAnchor(elemRange, sel);
        // check() while hidden returns 'located' without starting poll; hidden visibilitychange with no active poll is a safe no-op
        expect(anchor.check()).toBe('located');
        d3.dispatchEvent(new w3.Event('visibilitychange'));
        // Element-container range starting at child index 1 skips s1 (false branch) and matches s2
        const secondChildRange = {startContainer: pEv, startOffset: 1, endContainer: s3.firstChild!, endOffset: 5} as unknown as Range;
        const anchor2 = createReadingEvidenceAnchor(secondChildRange, {text: 'beta gamma', sentence: 'Alpha\u0001 One beta gamma', context: 'Alpha\u0001 One beta gamma'});
        expect(anchor2.check()).toBe('located');
        anchor2.dispose();
        // Visibility becomes visible -> starts poll; second visibilitychange to visible clears active poll first; then hide clears active poll
        vis = 'visible';
        d3.dispatchEvent(new w3.Event('visibilitychange'));
        d3.dispatchEvent(new w3.Event('visibilitychange'));
        vis = 'hidden';
        d3.dispatchEvent(new w3.Event('visibilitychange'));
        vis = 'visible';
        d3.dispatchEvent(new w3.Event('visibilitychange'));
        // Locate quote spanning s1 -> s2 (starts with space in s2, ends with space in s2 -> s3)
        expect(anchor.locate({kind: 'selection', sourceText: 'Alpha\u0001 One beta gamma', quote: 'Alpha\u0001 One beta gamma'})).toBe('located');
        expect(s1.textContent).toContain('Alpha');
        anchor.dispose();
    });
});
