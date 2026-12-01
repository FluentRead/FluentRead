/**
 * @file tests/coreSiteQualityBaseline.test.ts
 * 文件职责：为 X、GitHub、YouTube、arXiv 四个核心站点建立离线确定性翻译质量回归基线，防退化守护候选召回、保护区边界与翻译恢复幂等性。
 * 主要内容：基于 `tests/fixtures/core-sites/` 静态夹具运行真实 `TranslationCandidateCore`、`createTranslationSourceSnapshot` 与双语渲染/恢复链路，校验每个站点的适配器命中、候选基线计数、保护区零泄漏、受保护子树 `outerHTML` 字节不变性、零嵌套译文包装及翻译→恢复→重译幂等性。
 * 模块边界：纯离线 linkedom 确定性回归，不启动真实浏览器或发起外部网络请求；视觉几何与真实渲染回归由 `scripts/run-core-site-visual-baseline.cjs` 负责。
 */
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    TranslationCandidateCore,
    applyTranslationsToSnapshot,
    createTranslationSourceSnapshot,
} from '@/src/core/translation/public';
import {compileSiteRulePack} from '@/src/core/site-adaptation/compiler';
import {builtinSiteRulePack} from '@/src/core/site-adaptation/catalog';
import {appendBilingualTranslation} from '@/src/features/full-page-translation/content/renderer';
import {
    beginTranslation,
    markTranslationComplete,
    restoreAllTranslations,
    setBilingualContent,
} from '@/src/features/full-page-translation/content/state';

vi.mock('@/src/services/config/store', () => ({config: {style: 1, to: 'zh-Hans'}}));
vi.mock('@/src/core/config/catalog', () => ({options: {styles: []}}));
vi.mock('@/src/features/full-page-translation/content/layout', () => ({ensureTranslationTruncationLayout: vi.fn()}));

interface CoreSiteBaselineCase {
    id: string;
    fixtureFile: string;
    url: string;
    expectedAdapterId: string;
    requiredCandidateSelectors: readonly string[];
    expectedBaselineCandidateCount: number;
    protectedSubtreeSelectors: readonly string[];
    inlineProtectedChecks?: ReadonlyArray<{
        candidateSelector: string;
        protectedSelector: string;
        expectShouldStayOriginal?: boolean;
        forbiddenInTranslationSlots: string;
    }>;
}

const CORE_SITE_BASELINES: readonly CoreSiteBaselineCase[] = [
    {
        id: 'x',
        fixtureFile: 'tests/fixtures/core-sites/x-timeline-post.html',
        url: 'https://x.com/NASA/status/1571977394151383042',
        expectedAdapterId: 'x',
        requiredCandidateSelectors: [
            '#x-main-tweet',
            '#x-quote-tweet',
            '#x-reply-tweet',
        ],
        expectedBaselineCandidateCount: 3,
        protectedSubtreeSelectors: [
            '#x-protected-user-main',
            '#x-protected-time-main',
            '#x-protected-user-quote',
            '#x-protected-time-quote',
            '#x-protected-actions',
            '#x-protected-user-reply',
            '#x-protected-time-reply',
            '#x-protected-composer',
            '[data-testid="app-bar-back"]',
        ],
    },
    {
        id: 'github',
        fixtureFile: 'tests/fixtures/core-sites/github-issue-pr.html',
        url: 'https://github.com/FluentRead/FluentRead/pull/243',
        expectedAdapterId: 'github',
        requiredCandidateSelectors: [
            '#gh-pr-title',
            '#gh-md-heading',
            '#gh-md-p1',
            '#gh-md-task-1',
            '#gh-md-task-2',
            '#gh-comment-p1',
        ],
        expectedBaselineCandidateCount: 6,
        protectedSubtreeSelectors: [
            '#gh-protected-author',
            '#gh-protected-time',
            '#gh-protected-labels',
            '#gh-protected-comment-header',
            '#gh-protected-code-block',
            '#gh-protected-review-header',
            '#gh-protected-search-dialog',
        ],
        inlineProtectedChecks: [
            {
                candidateSelector: '#gh-md-p1',
                protectedSelector: '#gh-inline-code',
                forbiddenInTranslationSlots: 'TranslationCandidateCore',
            },
        ],
    },
    {
        id: 'youtube',
        fixtureFile: 'tests/fixtures/core-sites/youtube-watch-comments.html',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        expectedAdapterId: 'youtube',
        requiredCandidateSelectors: [
            '#yt-video-title',
            '#yt-description-text',
            '[data-fixture-id="yt-comment-1"]',
            '[data-fixture-id="yt-reply-1"]',
        ],
        expectedBaselineCandidateCount: 4,
        protectedSubtreeSelectors: [
            '#movie_player',
            '#search',
            '#owner-sub-count',
            '#yt-protected-views',
            '#yt-protected-date',
            '#yt-protected-comment-box',
        ],
    },
    {
        id: 'arxiv',
        fixtureFile: 'tests/fixtures/core-sites/arxiv-paper.html',
        url: 'https://arxiv.org/html/1706.03762v7',
        expectedAdapterId: 'arxiv',
        requiredCandidateSelectors: [
            '#arxiv-title',
            '#arxiv-contribution',
            '#arxiv-abs-abstract',
            '#arxiv-section-1',
            '#arxiv-p1',
            '#arxiv-section-2',
            '#arxiv-p2',
        ],
        expectedBaselineCandidateCount: 7,
        protectedSubtreeSelectors: [
            '#announcement-banner',
            '#arxiv-protected-header',
            '#arxiv-protected-navbar',
            '#arxiv-protected-author',
            '#arxiv-protected-affiliation',
            '#arxiv-protected-cite',
            '#arxiv-inline-math',
            '#arxiv-protected-display-equation',
            '#arxiv-protected-bib',
        ],
        inlineProtectedChecks: [
            {
                candidateSelector: '#arxiv-p1',
                protectedSelector: '#arxiv-inline-math',
                expectShouldStayOriginal: true,
                forbiddenInTranslationSlots: 'f(',
            },
            {
                candidateSelector: '#arxiv-p1',
                protectedSelector: '#arxiv-inline-math',
                expectShouldStayOriginal: true,
                forbiddenInTranslationSlots: 't−1',
            },
            {
                candidateSelector: '#arxiv-p1',
                protectedSelector: '#arxiv-protected-cite',
                expectShouldStayOriginal: true,
                forbiddenInTranslationSlots: 'Bahdanau et al.',
            },
            {
                candidateSelector: '#arxiv-contribution',
                protectedSelector: '#arxiv-contribution .ltx_note_type',
                forbiddenInTranslationSlots: 'thanks:',
            },
        ],
    },
];

const adapters = compileSiteRulePack(builtinSiteRulePack);

function loadFixtureDom(fixtureFile: string) {
    const html = readFileSync(resolve(process.cwd(), fixtureFile), 'utf8');
    const dom = parseHTML(html) as unknown as {document: Document; window: Window & Record<string, unknown>};
    vi.stubGlobal('document', dom.document);
    vi.stubGlobal('window', dom.window);
    vi.stubGlobal('HTMLElement', dom.window.HTMLElement);
    vi.stubGlobal('Element', dom.window.Element);
    vi.stubGlobal('Node', dom.window.Node);
    vi.stubGlobal('Text', dom.window.Text);
    vi.stubGlobal('DocumentFragment', dom.window.DocumentFragment);
    vi.stubGlobal('DOMParser', class FixtureDOMParser {
        parseFromString(markup: string) {
            return parseHTML(`<html><body>${markup}</body></html>`).document;
        }
    });
    vi.stubGlobal('NodeFilter', dom.window.NodeFilter);
    vi.stubGlobal('MutationObserver', dom.window.MutationObserver);
    return dom;
}

function captureProtectedOuterHtml(document: Document, selectors: readonly string[]): Map<string, string> {
    const snapshot = new Map<string, string>();
    for (const selector of selectors) {
        const node = document.querySelector(selector);
        expect(node, `Protected fixture element missing: ${selector}`).not.toBeNull();
        snapshot.set(selector, node!.outerHTML);
    }
    return snapshot;
}

function assertProtectedOuterHtmlUnchanged(
    document: Document,
    baseline: Map<string, string>,
    phase: string,
): void {
    for (const [selector, expectedHtml] of baseline.entries()) {
        const node = document.querySelector(selector);
        expect(node, `${phase}: protected element missing (${selector})`).not.toBeNull();
        expect(node!.outerHTML, `${phase}: protected outerHTML drifted (${selector})`).toBe(expectedHtml);
    }
}

function translateDiscoveredCandidates(
    document: Document,
    core: TranslationCandidateCore,
    round: number,
): number {
    const candidates = core.discover(document);
    for (let index = 0; index < candidates.length; index += 1) {
        const candidate = candidates[index]!;
        const element = candidate.element;
        const attempt = beginTranslation(element, 'bilingual');
        expect(attempt).not.toBeNull();
        const {state, generation} = attempt!;
        const snapshot = createTranslationSourceSnapshot(
            element,
            core.shouldStayOriginal,
            undefined,
            undefined,
            core.shouldOmitFromTranslation,
        );
        const translatedHtml = snapshot.slots.length > 0
            ? applyTranslationsToSnapshot(snapshot, snapshot.slots.map((_, slotIdx) => `基线译文-${round}-${index}-${slotIdx}`))
            : `基线译文-${round}-${index}`;
        const wrapper = appendBilingualTranslation(element, translatedHtml);
        setBilingualContent(element, wrapper);
        markTranslationComplete(element, state, generation, false);
    }
    return candidates.length;
}

function countWrappers(document: Document) {
    const wrappers = [...document.querySelectorAll('.fluent-read-bilingual-content')];
    const nested = wrappers.filter((wrapper) => Boolean(wrapper.parentElement?.closest('.fluent-read-bilingual-content')));
    return {total: wrappers.length, nested: nested.length};
}

afterEach(() => {
    try {
        restoreAllTranslations();
    } catch {
        // 测试未挂载任何翻译节点时忽略清理。
    }
    vi.unstubAllGlobals();
});

describe('core site deterministic offline quality baselines (X, GitHub, YouTube, arXiv)', () => {
    for (const site of CORE_SITE_BASELINES) {
        it(`${site.id}: 候选召回、保护区零泄漏、外层 HTML 字节一致与翻译→恢复→重译幂等`, () => {
            const {document} = loadFixtureDom(site.fixtureFile);
            const core = new TranslationCandidateCore({url: new URL(site.url), adapters});
            const protectedBefore = captureProtectedOuterHtml(document, site.protectedSubtreeSelectors);

            // 1. 候选召回与显式基线计数校验
            const discovered = core.discover(document);
            const adapterMatched = discovered.filter((candidate) => candidate.adapterId === site.expectedAdapterId);
            expect(adapterMatched.length, `${site.id} adapter candidate count`).toBe(site.expectedBaselineCandidateCount);

            for (const selector of site.requiredCandidateSelectors) {
                const target = document.querySelector(selector);
                expect(target, `${site.id} missing required target ${selector}`).not.toBeNull();
                const hit = discovered.some((candidate) => candidate.element === target && candidate.adapterId === site.expectedAdapterId);
                expect(hit, `${site.id} failed to discover ${selector}`).toBe(true);
            }

            // 2. 保护区零泄漏校验
            for (const selector of site.protectedSubtreeSelectors) {
                const protectedNode = document.querySelector(selector)!;
                const leaked = discovered.some((candidate) => protectedNode.contains(candidate.element));
                expect(leaked, `${site.id} leaked candidate inside protected zone ${selector}`).toBe(false);
            }

            // 3. 内联保护片段（代码、公式、引文）不得混入翻译槽
            for (const check of site.inlineProtectedChecks ?? []) {
                const candidateEl = document.querySelector<HTMLElement>(check.candidateSelector)!;
                const protectedEl = document.querySelector(check.protectedSelector)!;
                if (check.expectShouldStayOriginal) {
                    expect(core.shouldStayOriginal(protectedEl), `${site.id} ${check.protectedSelector} should stay original`).toBe(true);
                }
                const snapshot = createTranslationSourceSnapshot(
                    candidateEl,
                    core.shouldStayOriginal,
                    undefined,
                    undefined,
                    core.shouldOmitFromTranslation,
                );
                expect(snapshot.slots.map((slot) => slot.source).join(' ')).not.toContain(check.forbiddenInTranslationSlots);
            }

            // 4. 第一轮双语翻译
            const firstTranslatedCount = translateDiscoveredCandidates(document, core, 1);
            expect(firstTranslatedCount).toBeGreaterThanOrEqual(site.expectedBaselineCandidateCount);
            const afterFirst = countWrappers(document);
            expect(afterFirst.total).toBe(firstTranslatedCount);
            expect(afterFirst.nested).toBe(0);
            assertProtectedOuterHtmlUnchanged(document, protectedBefore, `${site.id}:after-first-translate`);

            // 5. 完整恢复原文
            restoreAllTranslations();
            const afterRestore = countWrappers(document);
            expect(afterRestore.total).toBe(0);
            expect(afterRestore.nested).toBe(0);
            assertProtectedOuterHtmlUnchanged(document, protectedBefore, `${site.id}:after-restore`);

            // 6. 恢复后再次发现并重译，验证幂等性与零嵌套/零重复包装
            const rediscovered = core.discover(document);
            expect(rediscovered.filter((candidate) => candidate.adapterId === site.expectedAdapterId).length)
                .toBe(site.expectedBaselineCandidateCount);
            const secondTranslatedCount = translateDiscoveredCandidates(document, core, 2);
            expect(secondTranslatedCount).toBe(firstTranslatedCount);
            const afterSecond = countWrappers(document);
            expect(afterSecond.total).toBe(firstTranslatedCount);
            expect(afterSecond.nested).toBe(0);
            assertProtectedOuterHtmlUnchanged(document, protectedBefore, `${site.id}:after-retranslate`);
        });
    }
});
