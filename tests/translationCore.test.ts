import {readFileSync} from 'node:fs';
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
    applyTranslationsToSnapshot,
    buildSingleTranslationSlots,
    buildWholeBlockTranslationSource,
    collectLiveTranslationTextSlots,
    createDeclarativeAdapter,
    createCurrentTranslationResolverBatch,
    createTranslationSourceSnapshot,
    extractTranslationText,
    extractTranslationTextFromNodes,
    getCurrentTranslationCore,
    getOpenShadowRoots,
    hasActiveTranslationLineClamp,
    isMeaningfulTranslationText,
    parseTranslationSlots,
    selectPreferredTranslationCandidate,
    serializeTranslationSlots,
    TranslationCandidateCore,
    resolveTranslationCandidateAtPoint,
} from '@/src/core/translation/public';
import {createTranslationCore} from './helpers/translationCore';
import {shouldSkipTranslationForTarget} from '@/src/core/language/detect';
import productionReleaseCases from './fixtures/target-language-releases.json';
import {
    evaluateElementHardGuard,
    evaluateHardGuard,
    getElementTagName,
    isDocumentSurfaceNoTranslateShell,
    isTextInNestedTranslationTooltip,
    isTranslationTooltip,
    findElementsAtPoint,
    findTextPointAtPoint,
    findNodeAtPoint,
    maxComposedAncestorDepth,
    safeClosest,
    safeMatches,
} from '@/src/core/translation/dom';
import {
    classifyGenericCandidate,
    collectDoubleBrParagraphBarriers,
    getAllScopeCandidateKind,
    getDirectInlineRuns,
    hasStructuralAncestor,
    hasDirectReadableText,
    isBlockBoundary,
    isStructuralContainer,
} from '@/src/core/translation/layout';
import {
    hasMeaningfulTranslationTextInNodes,
    isIdentifierLikeText,
    isTranslationTextNodeProtected,
    setMinimumTranslationTextLength,
} from '@/src/core/translation/text';
import {
    findAdapterPrunedAncestor,
    inheritCachedFlag,
} from '@/src/core/translation/internal';
import {resolveVisualTranslationRange} from '@/src/core/translation/visual';
import {defaultTranslationAdapters} from '@/src/core/translation/registry';
const bilibiliAdapter = defaultTranslationAdapters.find(adapter => adapter.id === 'bilibili')!;
const redditAdapter = defaultTranslationAdapters.find(adapter => adapter.id === 'reddit')!;

function page(html: string, url = 'https://example.test/article') {
    const {document} = parseHTML(`<html><head></head><body>${html}</body></html>`);
    const core = createTranslationCore({url: new URL(url)});
    return {document, core};
}

function installRangeStub(
    document: Document,
    text: Text,
    getClientRects: (startOffset: number, endOffset: number) => readonly object[] = () => [],
): () => void {
    const previous = Object.getOwnPropertyDescriptor(document, 'createRange');
    Object.defineProperty(document, 'createRange', {
        configurable: true,
        value: () => {
            let startContainer: Text | null = null;
            let endContainer: Text | null = null;
            let startOffset = 0;
            let endOffset = 0;
            return {
                get startContainer() { return startContainer; },
                get endContainer() { return endContainer; },
                get startOffset() { return startOffset; },
                get endOffset() { return endOffset; },
                setStart(node: Text, offset: number) { startContainer = node; startOffset = offset; },
                setEnd(node: Text, offset: number) { endContainer = node; endOffset = offset; },
                getClientRects: () => getClientRects(startOffset, endOffset),
                toString: () => text.nodeValue!.slice(startOffset, endOffset),
            } as unknown as Range;
        },
    });
    return () => {
        if (previous) Object.defineProperty(document, 'createRange', previous);
        else Reflect.deleteProperty(document, 'createRange');
    };
}

function candidateIds(document: Document, url?: string): string[] {
    const core = createTranslationCore({url: new URL(url ?? 'https://example.test/article')});
    return core.discover(document).map((candidate) => candidate.element.id).filter(Boolean);
}

describe('Hacker News reading boundaries', () => {
    const hnUrl = 'https://news.ycombinator.com/item?id=123';
    const readableText = (core: TranslationCandidateCore, candidate: ReturnType<TranslationCandidateCore['discover']>[number]) =>
        extractTranslationTextFromNodes(candidate.nodes ?? [candidate.element], core.shouldStayOriginal);

    it('separates Ask HN and comment paragraphs while retaining the direct opening text, links and inline code', () => {
        const {document, core} = page(`
            <table><tr><td class="title"><span class="titleline"><a id="story-title" href="item?id=123">Ask HN: How do you keep browser translation responsive?</a></span></td></tr>
            <tr><td><div class="toptext" id="ask-body">The author introduces the question before the first paragraph.
                <p id="ask-detail">The author explains the reading problem in detail.</p>
            </div></td></tr>
            <tr class="comtr"><td><div class="comment"><span class="commtext c00" id="comment-body">The reader shares a <a id="reference-link" href="https://example.test/guide">useful reference</a> and <code id="inline-code">requestIdleCallback()</code>.
                <p id="comment-detail">The second paragraph explains how the implementation works.</p>
                <p id="comment-conclusion">The final paragraph discusses performance on long threads.</p>
                <pre id="code-block"><code>function sample() { return 42; }</code></pre>
            </span></div></td></tr></table>
        `, hnUrl);
        const candidates = core.discover(document);
        expect(candidates.map(candidate => candidate.element.id)).toEqual([
            'story-title', 'ask-detail', 'ask-body', 'comment-detail', 'comment-conclusion', 'comment-body',
        ]);
        const opening = candidates.find(candidate => candidate.element.id === 'comment-body')!;
        expect(opening.nodes).toBeDefined();
        expect(readableText(core, opening)).toContain('useful reference');
        expect(readableText(core, opening)).not.toContain('requestIdleCallback');
        expect(readableText(core, opening)).not.toContain('second paragraph');
        expect(core.resolve(document.getElementById('reference-link')!.firstChild)?.nodes).toEqual(opening.nodes);
        expect(core.resolve(document.getElementById('comment-detail')!.firstChild)?.element.id).toBe('comment-detail');
        expect(core.resolve(document.getElementById('ask-detail')!.firstChild)?.element.id).toBe('ask-detail');
        expect(document.getElementById('inline-code')!.textContent).toBe('requestIdleCallback()');
        const detail = document.getElementById('comment-detail') as HTMLElement;
        const snapshot = createTranslationSourceSnapshot(detail, core.shouldStayOriginal);
        expect(snapshot.slots.map(slot => slot.source).join(' ')).toContain('second paragraph');
        expect(snapshot.clone.querySelector('pre')).toBeNull();
        expect(candidates.some(candidate => candidate.element.id === 'code-block')).toBe(false);
    });

    it('prunes identity, vote and navigation metadata from full and hover discovery and ignores their mutations', () => {
        const {document, core} = page(`
            <table><tr><td><span class="pagetop" id="navigation"><a>Hacker News</a> | new | past | comments</span></td></tr>
            <tr><td class="rank" id="rank">One</td><td class="votelinks" id="vote"><a>upvote this story</a></td><td class="title"><span class="titleline"><a id="story-title">A useful article about browser performance</a><span class="sitebit comhead" id="site-meta">(<a><span class="sitestr">example.test</span></a>)</span></span></td></tr>
            <tr><td class="subtext" id="story-meta"><span class="score">one hundred points</span> by <a class="hnuser">reader</a> <span class="age">three hours ago</span> | hide | ten comments</td></tr>
            <tr class="comtr"><td><span class="comhead" id="comment-meta"><a class="hnuser">reader</a> <span class="age">three hours ago</span> | <a>parent</a> | <a>next</a> <a>[–]</a></span>
            <div class="comment"><span class="commtext" id="comment-body">This comment is the readable content of the discussion.</span><div class="reply" id="reply"><p><font><u><a>reply</a></u></font></p></div></div></td></tr>
            <tr><td><a class="morelink" id="more">More</a></td></tr></table>
            <span class="yclinks" id="footer"><a>Guidelines</a> | <a>FAQ</a></span><form id="search"><label>Search:</label><input name="q"></form>
        `, hnUrl);
        expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['story-title', 'comment-body']);
        for (const id of ['navigation', 'rank', 'vote', 'site-meta', 'story-meta', 'comment-meta', 'reply', 'more', 'footer', 'search']) {
            const metadata = document.getElementById(id)!;
            expect(core.resolve(metadata.firstChild), id).toBeNull();
            expect(core.shouldStayOriginal(metadata), id).toBe(true);
            expect(core.shouldIgnoreMutation(metadata), id).toBe(true);
        }
        expect(core.shouldIgnoreMutation(document.getElementById('comment-body')!)).toBe(false);
    });

    it.each(['/faq', '/newsguidelines.html'])('retains generic reading content on %s', path => {
        const {document, core} = page('<main><h1 id="heading">Frequently asked questions</h1><p id="answer">This explanation should remain available for reading and translation.</p></main>', `https://news.ycombinator.com${path}`);
        expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['heading', 'answer']);
        expect(core.resolve(document.getElementById('answer')!.firstChild)?.element.id).toBe('answer');
    });

    it('keeps dense thread discovery bounded by the visible prose and does not visit metadata descendants', () => {
        const count = 300;
        const {document, core} = page(`<table>${Array.from({length: count}, (_, index) => `<tr class="comtr"><td>
            <span class="comhead"><a class="hnuser"><span id="metadata-${index}">reader ${index}</span></a><span class="age"><a>three hours ago</a></span><a>parent</a><a>next</a></span>
            <div class="comment"><span class="commtext" id="comment-${index}">The direct introduction presents a useful idea.
                <p id="detail-${index}">The implementation paragraph provides enough reading context.</p><p id="conclusion-${index}">The conclusion explains the tradeoff for a long discussion.</p>
            </span><div class="reply"><p><font><u><a>reply</a></u></font></p></div></div>
        </td></tr>`).join('')}</table>`, hnUrl);
        const steps = [...core.discoverSteps(document)];
        const candidates = steps.flatMap(step => step.candidate ? [step.candidate] : []);
        expect(candidates).toHaveLength(count * 3);
        expect(candidates.every(candidate => readableText(core, candidate).length < 100)).toBe(true);
        expect(steps.some(step => step.element.id.startsWith('metadata-'))).toBe(false);
        expect(steps.length).toBeLessThan(count * 21 + 10);
    }, 30_000);
});

describe('Explicit non-atomic inline reading containers', () => {
    function inlineCore() {
        return new TranslationCandidateCore({url: new URL('https://inline-reader.test'), adapters: [
            createDeclarativeAdapter({id: 'inline-reader', hosts: ['inline-reader.test'], genericCandidatePolicy: 'targets-only', targets: [
                {selector: '.prose p', match: 'closest', reason: 'paragraph'},
                {selector: '.prose', match: 'self', atomic: false, reason: 'container'},
            ]}),
        ]});
    }

    it('keeps ordinary inline containers outside the generic paragraph-splitting boundary', () => {
        const {document} = page('<main><span id="inline">Opening text outside an explicitly selected reading container.<p id="paragraph">The nested paragraph remains independently readable.</p></span></main>');
        const core = new TranslationCandidateCore({adapters: []});
        const inline = document.getElementById('inline')!;
        expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['paragraph']);
        expect(getDirectInlineRuns(inline, undefined, true)).toEqual([]);
        expect(core.resolve(inline.firstChild)).toBeNull();
    });

    it('retains the explicit span opening beside a separate paragraph and rejects an empty container', () => {
        const {document} = page('<main><span class="prose" id="source">The directly owned opening remains readable.<p id="paragraph">The nested paragraph has its own reading boundary.</p></span><span class="prose" id="empty"></span></main>');
        const core = inlineCore();
        const source = document.getElementById('source')!;
        const candidates = core.discover(document);
        expect(candidates.map(candidate => candidate.element.id)).toEqual(['paragraph', 'source']);
        const opening = candidates.find(candidate => candidate.element === source)!;
        expect(extractTranslationTextFromNodes(opening.nodes!)).toBe('The directly owned opening remains readable.');
        expect(core.resolve(source.firstChild)?.nodes).toEqual(opening.nodes);
        expect(core.resolve(document.getElementById('paragraph')!.firstChild)?.element.id).toBe('paragraph');
        expect(core.resolve(document.getElementById('empty'))).toBeNull();
    });

    it('preserves an explicit container inside a shadow root without crossing its neighboring reading boundary', () => {
        const {document} = page('<main><div id="host"><p id="light-neighbor">The light DOM paragraph is outside the explicit rule.</p></div></main>');
        const host = document.getElementById('host')!;
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<span class="prose" id="shadow-source">The shadow opening remains directly owned.<p id="shadow-paragraph">The shadow paragraph remains independently readable.</p></span><p id="shadow-neighbor">The neighboring shadow paragraph is outside the rule.</p>';
        const core = inlineCore();
        const original = shadow.innerHTML;
        const candidates = core.discover(document);
        expect(candidates.map(candidate => candidate.element.id)).toEqual(['shadow-paragraph', 'shadow-source']);
        const source = shadow.querySelector('#shadow-source')!;
        expect(core.resolve(source.firstChild)?.nodes).toEqual(candidates[1]!.nodes);
        expect(core.resolve(shadow.querySelector('#shadow-paragraph')!.firstChild)?.element.id).toBe('shadow-paragraph');
        expect(core.resolve(shadow.querySelector('#shadow-neighbor')!.firstChild)).toBeNull();
        expect(core.resolve(document.getElementById('light-neighbor')!.firstChild)).toBeNull();
        expect(shadow.innerHTML).toBe(original);
    });
});

describe('Forced discovery synchronous inspection', () => {
    it.each([false, true])('rescans an inline mutation from its explicit non-atomic reading owner (explicit target: %s)', explicitTarget => {
        const {document} = parseHTML('<html><body><main><div id="owner">The opening remains readable. <span id="bridge"><span id="dirty">The changed inline sentence remains owned.</span></span> The closing remains readable.</div><p id="neighbor">The neighboring paragraph is outside this rescan.</p></main></body></html>');
        const owner = document.getElementById('owner')!;
        const dirty = document.getElementById('dirty')!;
        const core = new TranslationCandidateCore({adapters: [{
            id: 'inline-mutation-owner', matches: () => true,
            decide: element => element === owner
                ? {kind: 'force-target', atomic: false, reason: 'reading-owner', ...(explicitTarget ? {target: owner} : {})}
                : {kind: 'pass'},
        }]});
        const original = document.body.innerHTML;
        const full = core.discover(owner);
        const partialSteps = [...core.discoverSteps(dirty)];
        const partial = partialSteps.flatMap(step => step.candidate ? [step.candidate] : []);
        expect(partialSteps[0]).toMatchObject({element: owner, phase: 'enter'});
        expect(partial.map(candidate => candidate.element)).toEqual(full.map(candidate => candidate.element));
        expect(partial).toHaveLength(1);
        expect(partial[0]!.element).toBe(owner);
        expect(extractTranslationText(partial[0]!.element, core.shouldStayOriginal)).toBe(owner.textContent);
        expect(partialSteps.some(step => step.element.id === 'neighbor')).toBe(false);
        expect(document.body.innerHTML).toBe(original);

        dirty.textContent = 'A later inline mutation must keep the same reading owner.';
        expect(core.discover(dirty).map(candidate => candidate.element)).toEqual([owner]);
        expect(owner.textContent).toContain('A later inline mutation must keep the same reading owner.');
    });

    it.each(['atomic', 'redirect'] as const)('does not promote a partial rescan past the nearest %s adapter boundary', boundary => {
        const {document} = parseHTML('<html><body><main><div id="outer"><div id="boundary"><span id="dirty">The inline mutation stays within its nearest boundary.</span></div></div><p id="redirect-target">An unrelated declared target.</p></main></body></html>');
        const outer = document.getElementById('outer')!;
        const nearest = document.getElementById('boundary')!;
        const dirty = document.getElementById('dirty')!;
        const target = document.getElementById('redirect-target')!;
        const core = new TranslationCandidateCore({adapters: [{
            id: 'nearest-reading-boundary', matches: () => true,
            decide: element => element === nearest
                ? boundary === 'atomic'
                    ? {kind: 'force-target', atomic: true, reason: 'atomic-boundary'}
                    : {kind: 'force-target', atomic: false, target, reason: 'redirect-boundary'}
                : element === outer
                    ? {kind: 'force-target', atomic: false, reason: 'outer-reading-owner'}
                    : {kind: 'pass'},
        }]});
        const original = document.body.innerHTML;
        const steps = [...core.discoverSteps(dirty)];
        expect(steps[0]).toMatchObject({element: dirty, phase: 'enter'});
        expect(steps.some(step => step.element === outer || step.element === target)).toBe(false);
        expect(document.body.innerHTML).toBe(original);
    });

    it('reuses the declared decision and wide ancestor selector misses within one enter step', () => {
        const {document} = parseHTML(`<html><body><main>${'<div>'.repeat(48)}<p id="source">The explicitly declared source remains independently readable.</p>${'</div>'.repeat(48)}</main></body></html>`);
        const source = document.getElementById('source')!;
        const prune = Array.from({length: 20}, (_, index) => `.missing-prune-${index}`);
        const adapter = createDeclarativeAdapter({id: 'forced-step', hosts: ['step-reader.test'],
            prune: [{selector: prune, reason: 'excluded'}],
            targets: [{selector: '#source', match: 'closest', reason: 'reading-source'}]});
        const decisions = vi.spyOn(adapter, 'decide');
        const closestCalls: string[] = [];
        const spies = Array.from(document.querySelectorAll('*')).map(element => {
            const nativeClosest = element.closest.bind(element);
            return vi.spyOn(element, 'closest').mockImplementation(selector => {
                if (selector === prune.join(',')) closestCalls.push(selector);
                return nativeClosest(selector);
            });
        });
        try {
            const core = new TranslationCandidateCore({url: new URL('https://step-reader.test'), adapters: [adapter]});
            const steps = core.discoverSteps(source);
            expect(steps.next().value).toMatchObject({element: source, phase: 'enter'});
            expect(decisions.mock.calls.filter(([element]) => element === source)).toHaveLength(1);
            expect(closestCalls).toHaveLength(2);
            expect(steps.next().value?.candidate?.element).toBe(source);
            expect(source.textContent).toBe('The explicitly declared source remains independently readable.');
        } finally { decisions.mockRestore(); spies.forEach(spy => spy.mockRestore()); }
    });

    it.each(['hard-guard', 'site-prune', 'target-loss'] as const)('reads %s afresh after a generator yields its first forced candidate', mutation => {
        const {document} = parseHTML('<html><body><main id="host" class="allowed"><p id="first">First explicitly eligible reading paragraph.</p><p id="second">Second independently eligible reading paragraph.</p></main></body></html>');
        const host = document.getElementById('host')!;
        const core = new TranslationCandidateCore({url: new URL('https://step-reader.test'), adapters: [
            createDeclarativeAdapter({id: 'yield-boundary', hosts: ['step-reader.test'], genericCandidatePolicy: 'targets-only',
                prune: [{selector: '.excluded', reason: 'excluded'}],
                keepOriginal: [{selector: '.excluded', reason: 'excluded-source'}],
                targets: [{selector: '.allowed p', match: 'closest', reason: 'eligible-paragraph'}]}),
        ]});
        const steps = core.discoverSteps(document);
        let first: ReturnType<typeof steps.next>;
        do { first = steps.next(); } while (!first.done && !first.value.candidate);
        expect(first.value?.candidate?.element.id).toBe('first');
        if (mutation === 'hard-guard') host.setAttribute('translate', 'no');
        else if (mutation === 'site-prune') host.classList.add('excluded');
        else host.classList.remove('allowed');
        expect([...steps].flatMap(step => step.candidate ? [step.candidate.element.id] : [])).toEqual([]);
        host.removeAttribute('translate');
        host.className = 'allowed';
        expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['first', 'second']);
    });
});

describe('Codeforces named form controls', () => {
    it('issue #492 continues discovery after a form input shadows tagName', () => {
        const {document} = parseHTML('<html><body><form><input name="tagName"></form><p id="statement">Read this problem statement and calculate the answer.</p></body></html>');
        const form = document.querySelector('form')!;
        // linkedom 不实现 HTMLFormElement 的命名属性访问，显式模拟浏览器真实返回值。
        Object.defineProperty(form, 'tagName', {value: form.querySelector('input')});
        expect(getElementTagName(form)).toBe('form');
        expect(getElementTagName(document.querySelector('input')!)).toBe('input');
        const core = createTranslationCore({url: new URL('https://codeforces.com/contest/2259/problem/A')});
        expect(core.discover(document).map(candidate => candidate.element)).toContain(document.querySelector('#statement'));
        expect(core.resolve(form.querySelector('input'))).toBeNull();
        expect(getElementTagName(Object.assign(Object.create(null), {tagName: {}}) as Element)).toBe('');
    });
});

describe('候选语言副本保留真实行内文字边界', () => {
    const languageOptions = {includeInlineCodeForLanguage: true};
    const withoutCodeAtoms = (copy: string) => copy.replace(/[\uFFFC\uFFFD]/gu, '').trim();
    const styleSurface = parseHTML('<html></html>').document.defaultView!;
    let previousStyle: PropertyDescriptor | undefined;
    beforeEach(() => { previousStyle = Object.getOwnPropertyDescriptor(styleSurface, 'getComputedStyle'); });
    afterEach(() => {
        if (previousStyle) Object.defineProperty(styleSurface, 'getComputedStyle', previousStyle);
        else Reflect.deleteProperty(styleSurface, 'getComputedStyle');
    });
    function inlineMarkup(source: string, mode: string): string {
        let ordinal = 0;
        return source.replace(/[A-Za-z][A-Za-z0-9_]*(?:[ +→][A-Za-z][A-Za-z0-9_]*)*/gu, token => {
            const tag = mode === 'mixed' ? ordinal++ % 2 ? 'strong' : 'code' : mode;
            return `<${tag}>${token}</${tag}>`;
        });
    }
    it.each(['mixed', 'span', 'strong', 'em'].flatMap(mode => productionReleaseCases.map(source => [mode, source] as const)))
    ('%s 发布说明仍以完整候选判断：%s', (mode, source) => {
        const {document} = page(`<p id="release">${inlineMarkup(source, mode)}</p><p id="foreign">Please read the complete translation instructions.</p>`);
        document.documentElement.setAttribute('lang', 'en');
        const paragraph = document.querySelector<HTMLElement>('#release')!;
        const providerSource = extractTranslationText(paragraph);
        const slots = collectLiveTranslationTextSlots(paragraph).map(slot => slot.source);
        for (const scope of ['content', 'all'] as const) {
            const core = createTranslationCore({url: new URL('https://github.com/FluentRead/FluentRead/releases'), scope});
            expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['release', 'foreign']);
            const inline = paragraph.querySelector('strong, span, em, code');
            if (mode !== 'mixed') expect(core.resolve(inline!.firstChild)?.element).toBe(paragraph);
            const copy = extractTranslationText(paragraph, core.shouldStayOriginal, undefined, languageOptions);
            expect(copy).toBe(source);
            expect(extractTranslationTextFromNodes([...paragraph.childNodes], core.shouldStayOriginal, undefined, languageOptions)).toBe(source);
            expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
            expect(shouldSkipTranslationForTarget(copy, 'en', ['zh-Hans'])).toBe(true);
            expect(shouldSkipTranslationForTarget(copy, 'en')).toBe(false);
            expect(shouldSkipTranslationForTarget(extractTranslationText(document.querySelector('#foreign')!, undefined, undefined, languageOptions), 'zh-Hans')).toBe(false);
        }
        expect(extractTranslationText(paragraph)).toBe(providerSource);
        expect(collectLiveTranslationTextSlots(paragraph).map(slot => slot.source)).toEqual(slots);
    });

    it.each([
        '<p>这里的并发队列配置已经完成。<br><span>Birds</span><br><strong>Fly</strong></p>',
        '<div>这里的并发队列配置已经完成。<p>Birds</p><p>Fly</p></div>',
        '<div>这里的并发队列配置已经完成。<p>Birds</p>Fly</div>',
        '<p>页面的运行状态正常，所有功能可以继续使用。<span>Birds</span><span class="notranslate"> gap </span><strong>Fly</strong></p>',
        '<p>页面的运行状态正常，所有功能可以继续使用。<span>Birds</span><span hidden> gap </span><strong>Fly</strong></p>',
        '<p>页面的运行状态正常，所有功能可以继续使用。<span>Birds</span><span class="katex"> gap </span><strong>Fly</strong></p>',
        '<p>页面的运行状态正常，所有功能可以继续使用。<strong>Please read the instructions.</strong></p>',
    ])('外语正文不跨换行、语义块或保护省略处拼成名称：%s', html => {
        const {document} = page(html);
        const element = document.body.firstElementChild!;
        const copy = extractTranslationText(element, undefined, undefined, languageOptions);
        expect(copy).not.toContain('BirdsFly');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget(copy, 'en', ['zh-Hans'])).toBe(false);
    });

    it('不扩大部分根节点范围，也不跨数组省略节点拼接名称', () => {
        const {document} = page('<p>页面的运行状态正常，所有功能可以继续使用。Birds<span> omitted </span>Fly</p>');
        const paragraph = document.querySelector('p')!;
        const copy = extractTranslationTextFromNodes([paragraph.firstChild!, paragraph.lastChild!], undefined, undefined, languageOptions);
        expect(copy).not.toContain('omitted');
        expect(copy).toContain('Birds\nFly');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget(extractTranslationTextFromNodes([paragraph.lastChild!], undefined, undefined, languageOptions), 'zh-Hans')).toBe(false);
    });

    it.each(['Hola', 'Vielen Dank', '这个软件的设置页面已经更新。'])('受保护代码自然正文不能替相邻 %s 证明英语目标', source => {
        const {document} = page(`<p><code>This application now loads all settings and connects to the server.</code>${source}</p>`);
        const paragraph = document.querySelector('p')!;
        expect(extractTranslationText(paragraph)).toBe(source);
        expect(withoutCodeAtoms(extractTranslationText(paragraph, undefined, undefined, languageOptions))).toBe(source);
        expect(shouldSkipTranslationForTarget(extractTranslationText(paragraph, undefined, undefined, languageOptions), 'en')).toBe(false);
    });

    it.each(['This App', 'Please Restart', 'Rivers Flow', 'fetch', 'This Application Works', 'Birds Fly Across Open Fields', 'This extremely long code documentation describes every available configuration parameter on the settings page.'])
    ('无法证明为技术名称的代码 %s 不提供正文语言证据', code => {
        const {document} = page(`<p><code>${code}</code>Hola</p>`);
        expect(shouldSkipTranslationForTarget(extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions), 'en')).toBe(false);
    });

    it.each(['GPU', 'requestHandler', 'Google Meet', 'MANGA Plus', 'requestHandler Plus', 'const value = 1;', 'api_key', 'browser.runtime', ''])
    ('有结构的代码/名称 %s 不改变可译槽', code => {
        const {document} = page(`<p>请求状态已经更新，新增<code>${code}</code>翻译服务，可以继续翻译。</p>`);
        const paragraph = document.querySelector('p')!;
        const providerSource = extractTranslationText(paragraph);
        const copy = extractTranslationText(paragraph, undefined, undefined, languageOptions);
        if (['const value = 1;', 'api_key', 'browser.runtime'].includes(code)) expect(copy).not.toContain(code);
        else expect(copy).toContain(code);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
        expect(extractTranslationText(paragraph)).toBe(providerSource);
    });

    it('多个受保护功能词不能组合成英语正文证据', () => {
        const {document} = page('<p><code>The</code> <code>and</code> <code>with</code> <code>this</code> <code>for</code> <code>the</code> Hola</p>');
        const paragraph = document.querySelector('p')!;
        const copy = extractTranslationText(paragraph, undefined, undefined, languageOptions);
        expect(withoutCodeAtoms(copy)).toBe('Hola');
        expect(extractTranslationText(paragraph)).toBe('Hola');
        expect(shouldSkipTranslationForTarget(copy, 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans', ['en'])).toBe(false);
    });

    it('部分 Text roots 不从代码中未提供的兄弟节点借名称资格', () => {
        const {document} = page('<p></p>');
        const paragraph = document.querySelector('p')!;
        const roots: Node[] = [];
        for (const word of ['The', 'and', 'with', 'this', 'for', 'the']) {
            const code = document.createElement('code');
            const partial = document.createTextNode(word);
            code.append(partial, document.createTextNode('Handler'));
            paragraph.append(code);
            roots.push(partial);
        }
        const outside = document.createTextNode(' Hola');
        paragraph.append(outside);
        roots.push(outside);
        const copy = extractTranslationTextFromNodes(roots, undefined, undefined, languageOptions);
        expect(withoutCodeAtoms(copy)).toBe('Hola');
        expect(copy).not.toContain('Handler');
        expect(shouldSkipTranslationForTarget(copy, 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans', ['en'])).toBe(false);
    });

    it.each([
        ['真实相邻行内根', '<p>请求状态已经更新，新增<span>Google</span> <strong>Meet</strong>翻译服务，可以继续翻译。</p>', 'children', true],
        ['根级 br', '<p>连接字段与并发配置已经完成，<code>scheduler</code><br>/fallback</p>', 'children', false],
        ['空语义块', '<div>页面的运行状态正常，所有功能可以继续使用。Birds<p></p>Fly</div>', 'children', false],
        ['空 CSS 块', '<p>页面的运行状态正常，所有功能可以继续使用。Birds<span id="break"></span>Fly</p>', 'css-block', false],
        ['未提供的中间根', '<p>页面的运行状态正常，所有功能可以继续使用。Birds<span> omitted </span>Fly</p>', 'omitted', false],
        ['独立控件标签', '<div><p>页面的运行状态正常，所有功能可以继续使用。</p><input type="button" value="Birds"><input type="button" value="Fly"></div>', 'children', false],
        ['部分代码先于完整根', '<p>连接字段与并发配置已经完成，<code>scheduler</code>/fallback 的连接处理通过。</p>', 'partial-first', true],
        ['完整根先于部分代码', '<p>连接字段与并发配置已经完成，<code>scheduler</code>/fallback 的连接处理通过。</p>', 'complete-first', true],
        ['部分代码没有原文前缀', '<p>连接字段与并发配置已经完成，<code>scheduler</code>/fallback 的连接处理通过。</p>', 'partial-only', false],
        ['空 roots', '<p>页面的运行状态正常，所有功能可以继续使用。</p>', 'none', true],
    ] as const)('roots 事实边界表：%s', (label, html, mode, skip) => {
        const {document} = page(html);
        const element = document.body.firstElementChild!;
        if (mode === 'css-block') Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: (node: Element) => ({display: node.id === 'break' ? 'block' : 'inline'}),
        });
        const code = element.querySelector('code');
        const roots: Node[] = mode === 'partial-first' ? [code!.firstChild!, element]
            : mode === 'complete-first' ? [element, code!.firstChild!]
            : mode === 'partial-only' ? [code!.firstChild!, element.lastChild!]
            : mode === 'omitted' ? [element.firstChild!, element.lastChild!]
            : mode === 'none' ? [] : [...element.childNodes];
        const providerSource = extractTranslationTextFromNodes(roots);
        const copy = extractTranslationTextFromNodes(roots, undefined, undefined, languageOptions);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(skip);
        expect(shouldSkipTranslationForTarget(copy, 'en', ['zh-Hans'])).toBe(skip);
        expect(extractTranslationTextFromNodes(roots)).toBe(providerSource);
        if (mode.startsWith('partial') || mode === 'complete-first') expect(copy).not.toContain('scheduler');
        if (mode === 'partial-first' || mode === 'complete-first') expect(copy.match(/\uFFFC/gu)).toHaveLength(1);
        if (mode === 'partial-only') expect(copy).not.toContain('\uFFFC');
        if (label === '根级 br') expect(copy).toContain('\uFFFC\n/fallback');
        if (['空语义块', '空 CSS 块', '未提供的中间根', '独立控件标签'].includes(label)) {
            expect(copy).toMatch(/Birds\n+Fly/u);
            expect(copy).not.toContain('BirdsFly');
        }
        if (mode === 'omitted') expect(copy).not.toContain('omitted');
        if (mode === 'none') expect(copy).toBe('');
    });

    it('直接文本 roots 保留隐藏片段省略处的边界', () => {
        const {document} = page('<p>页面的运行状态正常，所有功能可以继续使用。Birds<span hidden> gap </span>Fly</p>');
        const paragraph = document.querySelector('p')!;
        const copy = extractTranslationTextFromNodes([paragraph.firstChild!, paragraph.querySelector('span')!.firstChild!, paragraph.lastChild!], undefined, undefined, languageOptions);
        expect(copy).toContain('Birds\n');
        expect(copy).not.toContain('gap');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
    });

    it('宿主在读取间丢失文本值时不把空节点作为语言证据', () => {
        const {document} = page('<p><span>Hola</span></p>');
        const empty = document.querySelector('span')!.firstChild!;
        Object.defineProperty(empty, 'nodeValue', {configurable: true, value: null});
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(copy).toBe('');
        expect(shouldSkipTranslationForTarget(copy, 'en')).toBe(true);
    });

    it('复杂代码名称内部的后代不提供正文语言证据', () => {
        const {document} = page('<p>请求状态已经更新，新增<code>Google <span>Meet</span></code>翻译服务，可以继续翻译。</p>');
        const paragraph = document.querySelector('p')!;
        const copy = extractTranslationText(paragraph, undefined, undefined, languageOptions);
        expect(copy).toBe('请求状态已经更新，新增\uFFFD翻译服务，可以继续翻译。');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
        expect(extractTranslationText(paragraph)).not.toContain('Google');
    });

    it.each(['inline-block', 'inline-flex', 'inline-grid', 'ruby', 'contents', ''])('CSS %s 行内布局不会制造额外空格', display => {
        const {document} = page('<p>请求状态已经更新，新增<span>Google</span> <strong>Meet</strong>翻译服务，可以继续翻译。</p>');
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => ({display}),
        });
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(copy).toBe('请求状态已经更新，新增Google Meet翻译服务，可以继续翻译。');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
    });

    it.each(['block', 'flex', 'grid'])('CSS %s 独立行保留外语边界', display => {
        const {document} = page('<p>这里的并发队列配置已经完成。<span>Birds</span><strong>Fly</strong></p>');
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => ({display}),
        });
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(copy).toContain('Birds\nFly');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
    });

    it.each([
        ['div', 'block'], ['p', 'block'], ['div', ''], ['p', ''], ['span', 'block'], ['span', 'flex'], ['span', 'grid'],
    ])('完整候选内部空 %s/%s 块保留分行外语', (tag, display) => {
        const {document} = page(`<div>页面的运行状态正常，所有功能可以继续使用。<span>Birds</span><${tag} id="gap"></${tag}><strong>Fly</strong></div>`);
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({display: element.id === 'gap' ? display : 'inline'}),
        });
        const element = document.body.firstElementChild!;
        const source = extractTranslationText(element);
        const copy = extractTranslationText(element, undefined, undefined, languageOptions);
        expect(copy).toMatch(/Birds\n+Fly/u);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget(copy, 'en', ['zh-Hans'])).toBe(false);
        expect(extractTranslationText(element)).toBe(source);
    });

    it.each([
        ['div', 'none'], ['div', 'inline'], ['p', 'inline'], ['span', 'none'], ['span', 'inline'], ['span', 'inline-block'], ['span', 'contents'],
    ])('空 %s/%s 元素不打断真实相邻名称', (tag, display) => {
        const {document} = page(`<div>请求状态已经更新，新增<span>Google</span><${tag} id="gap"></${tag}><strong>Meet</strong>翻译服务，可以继续翻译。</div>`);
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({display: element.id === 'gap' ? display : 'inline'}),
        });
        const element = document.body.firstElementChild!;
        const copy = extractTranslationText(element, undefined, undefined, languageOptions);
        expect(copy).toContain('GoogleMeet');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
        expect(extractTranslationTextFromNodes([...element.childNodes], undefined, undefined, languageOptions)).toContain('GoogleMeet');
    });

    it('无语义块的离线片段不会因缓存空祖先制造边界', () => {
        const {document} = page('');
        const fragment = document.createElement('span');
        fragment.innerHTML = '请求状态已经更新，新增<span>Google</span> <strong>Meet</strong>翻译服务，可以继续翻译。';
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => ({display: 'inline'}),
        });
        const copy = extractTranslationText(fragment, undefined, undefined, languageOptions);
        expect(copy).toBe('请求状态已经更新，新增Google Meet翻译服务，可以继续翻译。');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
    });

    it('布局读取失败仍用语义块判断外语边界', () => {
        const {document} = page('<div>这里的并发队列配置已经完成。<p><span>Birds</span></p><p><strong>Fly</strong></p></div>');
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => { throw new Error('layout unavailable'); },
        });
        const copy = extractTranslationText(document.querySelector('div')!, undefined, undefined, languageOptions);
        expect(copy).toContain('Birds\nFly');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
    });

    it('shadow 内容沿现有 composed 祖先受 code 保护，不能替外部正文证明语言', () => {
        const {document} = page('<p><code><context-source></context-source></code><span id="outside">Hola</span></p>');
        const host = document.querySelector('context-source')!;
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<span>This application now loads all settings and connects to the server.</span>';
        const codeText = shadow.querySelector('span')!;
        const outside = document.querySelector('#outside')!;
        const copy = extractTranslationTextFromNodes([codeText, outside], undefined, undefined, languageOptions);
        expect(withoutCodeAtoms(copy)).toBe('Hola');
        expect(shouldSkipTranslationForTarget(copy, 'en')).toBe(false);
        expect(extractTranslationTextFromNodes([codeText, outside])).toBe('Hola');
    });

    it('不展开当前候选范围之外的 slot 投影正文', () => {
        const {document} = page('<p><context-source><span slot="source">This application now loads all settings and connects to the server.</span></context-source><span id="outside">Hola</span></p>');
        const host = document.querySelector('context-source')!;
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<code><slot name="source"></slot></code>';
        const code = shadow.querySelector('code')!;
        const copy = extractTranslationTextFromNodes([code, document.querySelector('#outside')!], undefined, undefined, languageOptions);
        expect(copy).toBe('Hola');
        expect(shouldSkipTranslationForTarget(copy, 'en')).toBe(false);
    });

    it.each(['scheduler', 'listener→router→typed input'])('结构 code %s 不提供外部 Hola 的正文语言证据', code => {
        const {document} = page(`<p><code>${code}</code>Hola</p>`);
        const paragraph = document.querySelector('p')!;
        const copy = extractTranslationText(paragraph, undefined, undefined, languageOptions);
        expect(copy).toBe('\uFFFCHola');
        expect(shouldSkipTranslationForTarget(copy, 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
        expect(extractTranslationText(paragraph)).toBe('Hola');
    });

    it.each([
        '<p>连接字段与并发配置已经完成。<code>scheduler</code>/Please retry</p>',
        '<p>连接字段与并发配置已经完成，<code>scheduler</code>/Please retry</p>',
        '<p>连接字段与并发配置已经完成，<code>scheduler</code>、Birds Fly</p>',
        '<p>连接字段与并发配置已经完成，<code>scheduler</code>、Birds Fly 是一句英文陈述。</p>',
        '<p>连接字段与并发配置已经完成，<code>scheduler</code>、“Birds Fly” 是原文内容。</p>',
        '<p>连接字段与并发配置已经完成，<code>scheduler</code>/ACCESS DENIED</p>',
        '<p>连接字段与并发配置已经完成，英文标题是 <code>scheduler</code>、Birds Fly。</p>',
        '<p>连接字段与并发配置已经完成，英文错误提示是 <code>scheduler</code>/Memory Corrupted。</p>',
        '<p>连接字段与并发配置已经完成，<code>scheduler</code><br>/fallback</p>',
        '<p>连接字段与并发配置已经完成，<code>scheduler</code><span hidden> gap </span>/fallback</p>',
        '<p>连接字段与并发配置已经完成，<code>Birds Fly Across Open Fields</code>/fallback</p>',
        '<p>连接字段与并发配置已经完成，<code>Please retry</code>/fallback</p>',
    ])('结构 code 锚点仍拒绝外语、引述、标题和保护边界：%s', html => {
        const {document} = page(html);
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget(copy, 'en', ['zh-Hans'])).toBe(false);
    });

    it('结构原子只补技术表达式，不把相邻普通正文当字段', () => {
        const {document} = page('<p>请求状态已经更新，<code>scheduler</code> Birds Fly 可以继续显示。</p>');
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
    });

    it('多个结构原子与实际术语形成有界并列技术表达式', () => {
        const {document} = page('<p>连接字段与并发配置已经完成，<code>scheduler</code>、broker、<code>probe</code>、client 的连接处理通过。</p>');
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(copy).toContain('broker、\uFFFC、client');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
    });

    it('结构原子没有连接符时不把两侧词串成一个技术表达式', () => {
        const {document} = page('<p>连接字段与并发配置已经完成，<code>scheduler</code> broker<code>probe</code>client 的字段配置保持独立。</p>');
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
    });

    it.each([
        ['已启用CPU后端，所有调用经XYZ ABC执行处理并保留原文。', true],
        ['已启用后台服务，所有调用经XYZ ABC执行处理并保留原文。', false],
    ] as const)('未知缩写组合需要同句独立技术缩写：%s', (source, skip) => {
        const {document} = page(`<p>${source}</p>`);
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(skip);
    });

    it('结构代码多文本节点只产生一个中性原子', () => {
        const {document} = page('<p>连接字段与并发配置已经完成，<code></code>/fallback 的连接处理通过。</p>');
        document.querySelector('code')!.append(document.createTextNode('listener→'), document.createTextNode('router'), document.createTextNode('→typed input'));
        const paragraph = document.querySelector('p')!;
        const copy = extractTranslationText(paragraph, undefined, undefined, languageOptions);
        expect(copy.match(/\uFFFC/gu)).toHaveLength(1);
        expect(copy).not.toContain('router');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
    });

    it.each([
        '<code>The<br>and<br>with<br>this<br>for<br>the</code>',
        '<code>The<span>and</span><strong>with</strong><em>this</em><span>for</span><strong>the</strong></code>',
        '<code>The<span hidden> x </span>and<span class="notranslate"> y </span>with this for the</code>',
    ])('含内部换行或保护边界的 code %s 不能把功能词借给外部 Hola', markup => {
        const {document} = page(`<p>${markup} Hola</p>`);
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({display: ['SPAN', 'STRONG', 'EM'].includes(element.tagName) ? 'block' : 'inline'}),
        });
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(copy).not.toContain('The');
        expect(copy).not.toContain('and');
        expect(copy).not.toContain('with');
        expect(shouldSkipTranslationForTarget(copy, 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans', ['en'])).toBe(false);
    });

    it('CSS block 的结构 code 不能跨块为其他行提供技术锚点', () => {
        const {document} = page('<p>连接字段与并发配置已经完成，<code>scheduler</code>/fallback</p>');
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({display: element.tagName === 'CODE' ? 'block' : 'inline'}),
        });
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(copy).toContain('\n\uFFFC\n/fallback');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
    });

    it('inline-block code 保留同行结构表达式的物理邻接', () => {
        const {document} = page('<p>连接字段与并发配置已经完成，<code>scheduler</code>/fallback 的连接处理通过。</p>');
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => ({display: 'inline-block'}),
        });
        const copy = extractTranslationText(document.querySelector('p')!, undefined, undefined, languageOptions);
        expect(copy).toContain('\uFFFC/fallback');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
    });

    it('隐藏/代码块污染保持省略，动态外语改文重新判断', () => {
        const {document} = page('<p>请求状态已经更新，可以继续翻译。<span hidden>Please read the instructions.</span><pre>Do not translate this source code block.</pre><code>中文代码注释</code></p>');
        const paragraph = document.querySelector('p')!;
        let copy = extractTranslationText(paragraph, undefined, undefined, languageOptions);
        expect(copy).not.toContain('Please');
        expect(copy).not.toContain('Do not');
        expect(copy).not.toContain('中文代码');
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(true);
        paragraph.innerHTML = '请求状态已经更新，可以继续翻译。<strong>Please restart the browser.</strong>';
        copy = extractTranslationText(paragraph, undefined, undefined, languageOptions);
        expect(shouldSkipTranslationForTarget(copy, 'zh-Hans')).toBe(false);
    });
});

describe('translation candidate core', () => {
    it.each(['content', 'all'] as const)('GitHub %s 范围跳过代码行子树，同时保留同一 diff 表格中的评论', scope => {
        const {document} = parseHTML(`<html><body><main><table class="diff-table"><tbody>
            <tr><td class="blob-code" id="code"><span>This is a source code comment, not page prose.</span></td></tr>
            <tr><td class="line-comments"><div class="markdown-body"><p id="review">Please explain the reason for this change.</p></div></td></tr>
            </tbody></table><p id="summary">The following changes improve the browser performance.</p>
            <table class="js-file-line-container"><tr><td id="file-code">Source file text stays unchanged.</td></tr></table></main></body></html>`);
        const core = createTranslationCore({url: new URL('https://github.com/openai/codex/compare/base...head'), scope});
        const code = document.querySelector('#code')!;
        const fileCode = document.querySelector('#file-code')!;
        const candidates = core.discover(document);
        expect(candidates.map(candidate => candidate.element.id)).toEqual(expect.arrayContaining(['review', 'summary']));
        expect(core.resolve(code.firstChild)).toBeNull();
        expect(core.resolve(fileCode.firstChild)).toBeNull();
        expect(core.shouldIgnoreMutation(code)).toBe(true);
        expect(extractTranslationText(document.querySelector('main')!, core.shouldStayOriginal)).not.toContain('source code comment');
        expect([...core.discoverSteps(code)].some(step => step.element === code.firstElementChild)).toBe(false);
        const other = createTranslationCore({url: new URL('https://example.test/'), scope});
        expect(other.shouldStayOriginal(code)).toBe(false);
        code.className = '';
        expect(core.shouldStayOriginal(code)).toBe(false);
        expect(core.shouldIgnoreMutation(code)).toBe(false);
    });
    it.each([
        ['provider', 'https://openrouter.ai/provider/minimax'],
        ['models', 'https://openrouter.ai/models'],
    ])('OpenRouter %s 页面保护模型名称但仍翻译描述', (_name, url) => {
        const {document} = parseHTML(`<html><body><ul><li>
            <a href="/minimax/hailuo-3"><span class="font-semibold" id="model-name"><span class="hidden md:block">MiniMax: H3 Max</span><span class="md:hidden">H3 Max</span></span></a>
            <a href="/minimax/hailuo-3"><div class="line-clamp-2"><p id="model-description">A detailed model description remains translatable.</p></div></a>
        </li></ul></body></html>`);
        const modelName = document.querySelector<HTMLElement>('#model-name')!;
        const description = document.querySelector<HTMLElement>('#model-description')!;
        for (const scope of ['content', 'all'] as const) {
            const core = createTranslationCore({url: new URL(url), scope});
            const candidates = core.discover(document);
            expect(core.resolve(modelName.querySelector('.hidden')?.firstChild), `${url} ${scope}`).toBeNull();
            expect(core.resolve(modelName.querySelector('.md\\:hidden')?.firstChild), `${url} ${scope}`).toBeNull();
            expect(core.resolve(description.firstChild)?.element, `${url} ${scope}`).toBe(description);
            expect(candidates.some(candidate => candidate.element === description), `${url} ${scope}`).toBe(true);
            const snapshot = createTranslationSourceSnapshot(document.querySelector('li')!, core.shouldStayOriginal,
                undefined, undefined, core.shouldOmitFromTranslation);
            expect(snapshot.slots.map(slot => slot.source), `${url} ${scope}`).toEqual(['A detailed model description remains translatable.']);
            expect(snapshot.clone.textContent, `${url} ${scope}`).not.toContain('MiniMax: H3 Max');
        }
    });

    it('OpenRouter 详情页只保护标题和 API 标识，普通 heading 仍可翻译', () => {
        const {document} = parseHTML(`<html><body>
            <div id="model-title-row"><h1 id="model-name">MiniMax H3 Max</h1>
                <h3 id="api-name" title="Model identifier for use in the API">minimax/hailuo-3</h3></div>
            <h2 id="performance">Models</h2><p id="detail-copy">Model details remain translatable.</p>
        </body></html>`);
        for (const scope of ['content', 'all'] as const) {
            const core = createTranslationCore({url: new URL('https://openrouter.ai/minimax/hailuo-3'), scope});
            const title = document.querySelector('#model-name')!;
            const api = document.querySelector('#api-name')!;
            expect(core.resolve(title.firstChild), scope).toBeNull();
            expect(core.resolve(api.firstChild), scope).toBeNull();
            expect(core.resolve(document.querySelector('#performance')!.firstChild)?.element, scope).toBe(document.querySelector('#performance'));
            expect(core.resolve(document.querySelector('#detail-copy')!.firstChild)?.element, scope).toBe(document.querySelector('#detail-copy'));
            const snapshot = createTranslationSourceSnapshot(document.querySelector('#model-title-row')!, core.shouldStayOriginal,
                undefined, undefined, core.shouldOmitFromTranslation);
            expect(snapshot.slots, scope).toHaveLength(0);
            expect(snapshot.clone.textContent?.trim(), scope).toBe('');
        }
    });

    it('非 OpenRouter 与伪域名仍按默认规则允许模型名称翻译', () => {
        const html = '<ul><li><a href="/minimax/hailuo-3"><span class="font-semibold" id="model-name">MiniMax: H3 Max</span></a><a href="/minimax/hailuo-3"><div class="line-clamp-2"><p id="model-description">A detailed model description remains translatable.</p></div></a></li></ul>';
        for (const url of ['https://example.test/models', 'https://openrouter.ai.attacker.invalid/models']) {
            const {document} = parseHTML(`<html><body>${html}</body></html>`);
            const core = createTranslationCore({url: new URL(url)});
            expect(core.resolve(document.querySelector('#model-name')!.firstChild), url).not.toBeNull();
        }
    });

    it('只放行 text/plain 文档的顶层 pre，HTML 页面中的 pre 仍保持保护', () => {
        const htmlPage = page('<pre id="html-pre">const value = 1;</pre>');
        expect(htmlPage.core.discover(htmlPage.document).map((candidate) => candidate.element.id))
            .not.toContain('html-pre');

        const plainPage = page('<pre id="plain-pre">First line\nSecond line</pre>');
        Object.defineProperty(plainPage.document, 'contentType', {
            configurable: true,
            value: 'text/plain',
        });
        const plainPre = plainPage.document.querySelector('#plain-pre')!;

        expect(plainPage.core.discover(plainPage.document)).toEqual([
            expect.objectContaining({
                element: plainPre,
                kind: 'content',
                reason: 'generic-readable-block',
            }),
        ]);
        expect(extractTranslationText(plainPre)).toBe('First line Second line');
    });

    it('图标字体连字不会混入全文、悬浮和富文本请求，恢复时保留原始图标', () => {
        const {document, core} = page('<p id="prose">Open <span id="icon">settings</span> to continue.</p><p id="standalone">keyboard_return</p>');
        const view = document.defaultView!;
        const descriptor = Object.getOwnPropertyDescriptor(view, 'getComputedStyle');
        let iconFamily = '';
        Object.defineProperty(view, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({
                display: element.tagName === 'P' ? 'block' : 'inline',
                fontFamily: ['icon', 'standalone'].includes(element.id) ? iconFamily : 'Arial',
            }),
        });
        try {
            const prose = document.querySelector('#prose') as HTMLElement;
                const icon = document.querySelector('#icon') as HTMLElement;
            for (const family of [
                'Google Symbols', '"Material Icons"', "'Material Icons Outlined'",
                'Material Symbols Rounded, sans-serif', 'FontAwesome', 'Font Awesome 6 Free',
            ]) {
                iconFamily = family;
                expect(core.discover(document).map((candidate) => candidate.element.id)).toEqual(['prose']);
                expect(core.resolve(icon)?.element).toBe(prose);
                expect(core.resolve(document.querySelector('#standalone'))).toBeNull();
                expect(extractTranslationText(prose)).toBe('Open to continue.');
                const snapshot = createTranslationSourceSnapshot(prose);
                expect(snapshot.slots.map((slot) => slot.source)).toEqual(['Open', 'to continue.']);
                const translated = applyTranslationsToSnapshot(snapshot, ['打开', '以继续。']);
                expect(translated).not.toContain('settings');
                expect(translated).toContain('打开');
                expect(icon.textContent).toBe('settings');
            }
            for (const family of ['Arial, "Material Symbols Rounded"', 'Arial']) {
                iconFamily = family;
                expect(extractTranslationText(prose)).toBe('Open settings to continue.');
                expect(core.resolve(icon)?.element).toBe(prose);
            }
            iconFamily = 'Material IconsCustom';
            expect(extractTranslationText(prose)).toBe('Open settings to continue.');
        } finally {
            if (descriptor) Object.defineProperty(view, 'getComputedStyle', descriptor);
            else Reflect.deleteProperty(view, 'getComputedStyle');
        }
    });

    it('保留 engine 自身的祖先深度防线，并缓存实际检查过的祖先', () => {
        const ancestors = ['parent', 'grandparent', 'too-deep'];

        expect(findAdapterPrunedAncestor(
            ancestors,
            2,
            () => ({decision: {kind: 'pass'}}),
        )).toEqual({
            result: {reason: 'ancestor-depth-limit'},
            inspected: ['parent', 'grandparent'],
        });
        expect(findAdapterPrunedAncestor(
            ancestors,
            4,
            (ancestor) => ancestor === 'grandparent'
                ? {decision: {kind: 'prune-subtree', reason: ''}, adapterId: 'bounded-adapter'}
                : {decision: {kind: 'pass'}},
        )).toEqual({
            result: {reason: 'adapter-pruned', adapterId: 'bounded-adapter'},
            inspected: ['parent', 'grandparent'],
        });
        expect(findAdapterPrunedAncestor(
            ancestors.slice(0, 1),
            2,
            () => ({decision: {kind: 'pass'}}),
        )).toEqual({result: null, inspected: ['parent']});
    });

    it('engine 本轮布尔缓存支持祖先继承', () => {
        const parent = {};
        const child = {};
        const flags = new WeakMap<object, boolean>([[parent, true], [child, false]]);

        expect(inheritCachedFlag(parent, flags)).toBe(true);
        expect(inheritCachedFlag(child, flags)).toBe(false);
        expect(inheritCachedFlag(null, flags)).toBe(false);
    });

    it('keeps inline links and emphasis inside one paragraph candidate', () => {
        const {document, core} = page(`
            <main><p id="prose">Read <a id="link">the guide</a> with <strong>care</strong>.</p></main>
        `);
        const prose = document.querySelector('#prose')!;
        const link = document.querySelector('#link')!;

        expect(core.discover(document).map((item) => item.element)).toEqual([prose]);
        expect(core.resolve(link)?.element).toBe(prose);
    });

    it('uses the same candidate for full discovery and hover resolution', () => {
        const {document, core} = page('<main><section><p id="target"><span id="hit">A complete sentence to translate.</span></p></section></main>');
        const full = core.discover(document).find((item) => item.element.id === 'target');
        const hover = core.resolve(document.querySelector('#hit'));

        expect(full).toBeDefined();
        expect(hover?.element).toBe(full?.element);
        expect(hover?.kind).toBe(full?.kind);
    });

    it('500 个全部节点候选在同步批量解析中共享祖先守卫，下一批重新读取宿主样式', () => {
        const {document, window} = parseHTML('<html><body><main>' + Array.from({length: 500}, (_, index) =>
            `<section><p>Readable batch paragraph ${index}.</p></section>`).join('') + '</main></body></html>');
        const core = new TranslationCandidateCore({scope: 'all'});
        const previousStyle = Object.getOwnPropertyDescriptor(window, 'getComputedStyle');
        let bodyReads = 0;
        let hidden = false;
        Object.defineProperty(window, 'getComputedStyle', {configurable: true, value: (element: Element) => {
            if (element === document.body) bodyReads += 1;
            return {display: 'block', position: 'static', fontFamily: 'serif',
                visibility: element === document.body && hidden ? 'hidden' : 'visible'};
        }});
        try {
            const paragraphs = [...document.querySelectorAll('p')];
            const resolve = core.createSynchronousResolver();
            expect(resolve(null)).toBeNull();
            paragraphs.forEach(paragraph => expect(resolve(paragraph)).toMatchObject({element: paragraph, scope: 'all'}));
            expect(bodyReads).toBeLessThanOrEqual(3);
            hidden = true;
            bodyReads = 0;
            const resolveHidden = core.createSynchronousResolver();
            paragraphs.forEach(paragraph => expect(resolveHidden(paragraph)).toBeNull());
            expect(bodyReads).toBeLessThanOrEqual(3);
            expect(bodyReads).toBeGreaterThan(0);
        } finally {
            if (previousStyle) Object.defineProperty(window, 'getComputedStyle', previousStyle);
            else Reflect.deleteProperty(window, 'getComputedStyle');
        }
    });

    it('正文同步批量解析拒绝文档和空命中后仍解析同批普通文本', () => {
        const {document} = parseHTML('<html><body><p id="source">A readable source after invalid hits.</p></body></html>');
        const source = document.querySelector('p')!;
        const resolve = new TranslationCandidateCore().createSynchronousResolver();
        expect(resolve(document)).toBeNull();
        expect(resolve(undefined)).toBeNull();
        expect(resolve(source.firstChild)?.element).toBe(source);
    });

    it('结构区中的容器保留独立语义标题但不吞并相邻导航文本', () => {
        const {document} = parseHTML('<html><body><nav><div id="group">Navigation prefix.<h2 id="heading">A readable heading inside navigation.</h2>Navigation suffix.</div></nav></body></html>');
        const candidates = new TranslationCandidateCore().discover(document);
        expect(candidates.map(candidate => candidate.element.id)).toEqual(['heading']);
        expect(candidates.some(candidate => candidate.nodes?.length)).toBe(false);
    });

    it('全部节点对 ARIA 工具栏自身和内部段落使用原位控件展示', () => {
        const {document} = parseHTML('<html><body><div role="toolbar" id="toolbar"><p id="label">Toolbar status label.</p></div><p id="article">An independent reading paragraph.</p></body></html>');
        expect(getAllScopeCandidateKind(document.querySelector('#toolbar')!)).toBe('control');
        expect(getAllScopeCandidateKind(document.querySelector('#label')!)).toBe('control');
        expect(getAllScopeCandidateKind(document.querySelector('#article')!)).toBe('content');
    });

    it('正文批量解析不复用其他命中的外壳放行标记或保护边界', () => {
        const {document, core} = page('<div translate="no" id="shell"><p id="inside">Readable application paragraph.</p></div><p id="outside">Another readable paragraph.</p>');
        const resolve = core.createSynchronousResolver();
        expect(resolve(document.querySelector('#inside'))).toMatchObject({allowTopLevelApplicationShell: true});
        expect(resolve(document.querySelector('#shell'))).toBeNull();
        const outside = resolve(document.querySelector('#outside'));
        expect(outside?.element).toBe(document.querySelector('#outside'));
        expect(outside?.allowTopLevelApplicationShell).toBeUndefined();
    });

    it('无适配器的正文同步解析接受文本，空与非元素命中不污染后续候选', () => {
        const {document} = parseHTML('<html><body><main><p>Readable paragraph for synchronous resolution.</p></main></body></html>');
        const paragraph = document.querySelector('p')!;
        const core = new TranslationCandidateCore({scope: 'content', adapters: []});
        const resolve = core.createSynchronousResolver();
        expect(resolve(undefined)).toBeNull();
        expect(resolve(null)).toBeNull();
        expect(resolve(document.createComment('not readable text'))).toBeNull();
        expect(resolve(document.createTextNode('Detached readable text.'))).toBeNull();
        expect(resolve(paragraph.firstChild)?.element).toBe(paragraph);
        expect(resolve(paragraph)?.element).toBe(paragraph);
        expect(resolve(document)).toBeNull();
        expect(paragraph.textContent).toBe('Readable paragraph for synchronous resolution.');
    });

    it('当前文档的同批解析按范围隔离核心，下一批反映新保护属性', () => {
        const {document} = parseHTML('<html><body><main><p>Readable article source.</p></main><nav><p>Readable navigation source.</p></nav></body></html>');
        const article = document.querySelector('main p')!;
        const navigation = document.querySelector('nav p')!;
        const resolve = createCurrentTranslationResolverBatch();
        expect(resolve(article)?.element).toBe(article);
        expect(resolve(navigation)).toBeNull();
        expect(resolve(navigation, 'all')?.element).toBe(navigation);
        expect(resolve(article, 'all')?.element).toBe(article);
        navigation.setAttribute('translate', 'no');
        expect(createCurrentTranslationResolverBatch()(navigation, 'all')).toBeNull();
    });

    it('同步解析复用内联分组时仍按每次命中的原节点选择前后两段', () => {
        const {document} = parseHTML('<html><body><div>First readable inline sentence.<p>A separate paragraph.</p>Last readable inline sentence.</div></body></html>');
        const container = document.querySelector('div')!;
        const core = new TranslationCandidateCore({scope: 'all'});
        const resolve = core.createSynchronousResolver();
        const first = resolve(container.firstChild);
        const last = resolve(container.lastChild);
        expect(first?.element).toBe(container);
        expect(last?.element).toBe(container);
        expect(first?.nodes).toEqual([container.firstChild]);
        expect(last?.nodes).toEqual([container.lastChild]);
    });

    it('仅显式目标的适配器重定向不能从当前内联容器偷取来源', () => {
        const {document} = parseHTML('<html><body><div id="redirect">Readable redirected text.<p>A separate paragraph.</p>More readable text.</div><p id="target">The declared target.</p></body></html>');
        const redirect = document.querySelector('#redirect')!;
        const target = document.querySelector<HTMLElement>('#target')!;
        const core = new TranslationCandidateCore({adapters: [{
            id: 'redirect-only', matches: () => true, genericCandidatePolicy: 'targets-only',
            decide: element => element === redirect
                ? {kind: 'force-target', atomic: false, target, reason: 'redirect'}
                : {kind: 'pass'},
        }]});
        expect(core.resolve(redirect.firstChild)?.element).toBe(target);
        expect(core.resolve(redirect)?.element).toBe(target);
        target.hidden = true;
        const atomicCore = new TranslationCandidateCore({adapters: [{
            id: 'atomic-redirect-only', matches: () => true, genericCandidatePolicy: 'targets-only',
            decide: element => element === redirect
                ? {kind: 'force-target', target, reason: 'atomic-redirect'} : {kind: 'pass'},
        }]});
        expect(atomicCore.resolve(redirect.firstChild)).toBeNull();
    });

    it('显式非原子容器保留前后内联段，命中未声明的块子节点仍沿用容器目标', () => {
        const {document} = parseHTML('<html><body><div id="declared">First readable group.<p>A separate undeclared paragraph.</p>Last readable group.</div></body></html>');
        const declared = document.querySelector('div')!;
        const core = new TranslationCandidateCore({adapters: [{
            id: 'container-only', matches: () => true, genericCandidatePolicy: 'targets-only',
            decide: element => element === declared
                ? {kind: 'force-target', atomic: false, reason: 'declared-container'} : {kind: 'pass'},
        }]});
        expect(core.resolve(declared.firstChild)?.nodes).toEqual([declared.firstChild]);
        expect(core.resolve(declared.lastChild)?.nodes).toEqual([declared.lastChild]);
        expect(core.resolve(declared.querySelector('p')!.firstChild)).toMatchObject({element: declared});
    });

    it('带独立子按钮的显式交互容器内联段继续采用控件展示路径', () => {
        const {document} = parseHTML('<html><body><div role="button">First readable label.<button>A separate action.</button>Last readable label.</div></body></html>');
        const container = document.querySelector('div')!;
        const core = new TranslationCandidateCore({adapters: [{
            id: 'composite-control', matches: () => true,
            decide: element => element === container
                ? {kind: 'force-target', atomic: false, reason: 'composite-control'} : {kind: 'pass'},
        }]});
        expect(core.resolve(container.firstChild)).toMatchObject({element: container, kind: 'control',
            nodes: [container.firstChild]});
    });

    it('全部节点的已物化片段沿宿主决定控件种类，脱离宿主时仍可识别自身', () => {
        const {document} = parseHTML('<html><body><button><span data-fr-translation-segment="true">Read the action.</span></button></body></html>');
        const segment = document.querySelector('span')!;
        const core = new TranslationCandidateCore({scope: 'all'});
        expect(new TranslationCandidateCore().resolve(segment)).toMatchObject({element: segment, kind: 'control'});
        expect(core.resolve(segment)).toMatchObject({element: segment, kind: 'control', scope: 'all'});
        segment.remove();
        expect(core.resolve(segment)).toMatchObject({element: segment, kind: 'control', scope: 'all'});
    });

    it.each(['visible', 'hidden', 'adapter'] as const)('动态控件标签的 %s 状态遵守外壳提升和保护门禁', kind => {
        const {document} = parseHTML('<html><body><button><span>Readable action label.</span></button></body></html>');
        const label = document.querySelector<HTMLElement>('span')!;
        const button = document.querySelector('button')!;
        if (kind === 'hidden') label.hidden = true;
        const core = new TranslationCandidateCore({adapters: kind === 'adapter' ? [{
            id: 'protected-label', matches: () => true,
            decide: element => element === label ? {kind: 'prune-subtree', reason: 'owned-label'} : {kind: 'pass'},
        }] : []});
        const steps = [...core.discoverSteps(label)];
        expect(steps.some(step => step.element === button)).toBe(kind === 'visible');
        expect(steps.some(step => step.candidate)).toBe(kind === 'visible');
    });

    it('reclassifies a candidate when its interactive role changes', () => {
        const {document, core} = page('<main><p id="target">A complete sentence to translate.</p></main>');
        const target = document.querySelector('#target')!;

        expect(core.inspect(target).candidate?.kind).toBe('content');
        target.setAttribute('role', 'button');
        expect(core.inspect(target).candidate?.kind).toBe('control');
    });

    it('does not duplicate parent containers around paragraph children', () => {
        const ids = candidateIds(parseHTML(`
            <html><body><article id="article"><div id="wrapper">
                <p id="first">First readable paragraph.</p>
                <p id="second">Second readable paragraph.</p>
            </div></article></body></html>
        `).document);

        expect(ids).toEqual(['first', 'second']);
    });

    it('segments direct inline runs around block children for full and hover', () => {
        const {document, core} = page(`
            <main><div id="mixed">Intro <strong>text</strong>
                <p id="child">Child paragraph.</p>
                Tail <em>text</em>
            </div></main>
        `);
        const mixed = document.querySelector('#mixed')!;
        const child = document.querySelector('#child')!;
        const intro = Array.from(mixed.childNodes).find((node) => node.textContent?.includes('Intro'))!;
        const tail = Array.from(mixed.childNodes).find((node) => node.textContent?.includes('Tail'))!;
        const candidates = core.discover(document);
        const runs = candidates.filter((candidate) => candidate.element === mixed && candidate.nodes);

        expect(candidates.map((candidate) => candidate.element)).toContain(child);
        expect(runs).toHaveLength(2);
        expect(runs.map((candidate) => candidate.nodes?.map((node) => node.textContent).join('').trim()))
            .toEqual(['Intro text', 'Tail text']);
        expect(core.resolve(intro)?.nodes).toEqual(runs[0]?.nodes);
        expect(core.resolve(tail)?.nodes).toEqual(runs[1]?.nodes);
    });

    it('keeps an inline-styled semantic paragraph out of a parent run', () => {
        const {document, core} = page(`
            <main><div id="mixed">
                <p id="semantic-leaf" style="display:inline">A semantic paragraph kept in place.</p>
                <ul><li>A separate block child.</li></ul>
            </div></main>
        `);
        const paragraph = document.querySelector('#semantic-leaf')!;
        const candidates = core.discover(document);

        expect(candidates.find((candidate) => candidate.element === paragraph)).toBeDefined();
        expect(candidates.some((candidate) => candidate.nodes?.includes(paragraph as ChildNode))).toBe(false);
    });

    it('keeps an inline direct-child subtree out of an ancestor run when its descendant owns a candidate', () => {
        const {document, core} = page(`
            <main><div id="theorem">
                <h6 id="definition">Definition 2.4.</h6>
                <div id="paragraph-shell"><p id="statement">
                    A bounded operator has a unique continuous extension.
                </p></div>
            </div></main>
        `);
        const view = document.defaultView!;
        Object.defineProperty(view, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({
                display: ['paragraph-shell', 'statement'].includes(element.id)
                    ? 'inline'
                    : ['MAIN', 'DIV', 'H6'].includes(element.tagName) ? 'block' : 'inline',
            }),
        });
        const theorem = document.querySelector('#theorem')!;
        const paragraphShell = document.querySelector('#paragraph-shell')!;
        const statement = document.querySelector('#statement')!;
        const candidates = core.discover(document);

        expect(candidates.find((candidate) => candidate.element === statement)).toBeDefined();
        expect(candidates.some((candidate) => candidate.element === theorem &&
            candidate.nodes?.some((node) => node === paragraphShell ||
                (node.nodeType === 1 && (node as Element).contains(statement))))).toBe(false);
        expect(candidates.map((candidate) => candidate.element.id)).toEqual(['definition', 'statement']);
    });

    it('resolves parent direct text to the same run that full discovery splits around a candidate subtree', () => {
        const {document, core} = page(`
            <main><div id="theorem">
                <h6 id="definition">Definition 2.4.</h6>
                Context before
                <div id="paragraph-shell"><p id="statement">
                    A bounded operator has a unique continuous extension.
                </p></div>
                Context after
            </div></main>
        `);
        const view = document.defaultView!;
        Object.defineProperty(view, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({
                display: ['paragraph-shell', 'statement', 'added-shell', 'added-statement'].includes(element.id)
                    ? 'inline'
                    : ['MAIN', 'DIV', 'H6'].includes(element.tagName) ? 'block' : 'inline',
            }),
        });
        const theorem = document.querySelector('#theorem')!;
        const paragraphShell = document.querySelector('#paragraph-shell')!;
        const statement = document.querySelector('#statement')!;
        const contextBefore = Array.from(theorem.childNodes).find((node) =>
            node.nodeType === 3 && node.textContent?.includes('Context before'))!;
        const contextAfter = Array.from(theorem.childNodes).find((node) =>
            node.nodeType === 3 && node.textContent?.includes('Context after'))!;
        const parentHoverBeforeDiscovery = core.resolve(contextBefore);
        const childHoverBeforeDiscovery = core.resolve(statement.firstChild);
        const fullRuns = core.discover(document).filter((candidate) =>
            candidate.element === theorem && candidate.nodes);
        const parentHoverBefore = core.resolve(contextBefore);
        const parentHoverAfter = core.resolve(contextAfter);

        expect(fullRuns.map((candidate) => candidate.nodes?.map((node) => node.textContent).join('').trim()))
            .toEqual(['Context before', 'Context after']);
        expect(parentHoverBeforeDiscovery?.nodes).toEqual(fullRuns[0]?.nodes);
        expect(parentHoverBeforeDiscovery?.nodes).not.toContain(paragraphShell);
        expect(childHoverBeforeDiscovery)
            .toMatchObject({element: statement, reason: 'generic-readable-block'});
        expect(parentHoverBefore).toMatchObject({element: theorem, reason: 'generic-inline-run'});
        expect(parentHoverBefore?.nodes).toEqual(fullRuns[0]?.nodes);
        expect(parentHoverAfter?.nodes).toEqual(fullRuns[1]?.nodes);
        expect(parentHoverBefore?.nodes).not.toContain(paragraphShell);

        const addedShell = document.createElement('div');
        addedShell.id = 'added-shell';
        const addedStatement = document.createElement('p');
        addedStatement.id = 'added-statement';
        addedStatement.textContent = 'A dynamically inserted statement remains independently translatable.';
        addedShell.append(addedStatement);
        theorem.append(addedShell);

        const parentHoverAfterMutation = core.resolve(contextAfter);
        expect(parentHoverAfterMutation?.nodes).toEqual(fullRuns[1]?.nodes);
        expect(parentHoverAfterMutation?.nodes).not.toContain(addedShell);
    });

    it('revalidates stale child barriers before resolving a mutated inline run', () => {
        const {document, core} = page(`
            <main><div id="parent">
                Before
                <span id="changed-shell"><p id="changed-candidate">
                    The first nested paragraph starts as its own candidate.
                </p></span>
                Middle
                <span id="live-shell"><p id="live-candidate">
                    The second nested paragraph remains independently translatable.
                </p></span>
                After
            </div></main>
        `);
        const view = document.defaultView!;
        Object.defineProperty(view, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({
                display: element.tagName === 'SPAN' ? 'inline' : 'block',
            }),
        });
        const parent = document.querySelector('#parent')!;
        const changedShell = document.querySelector('#changed-shell')!;
        const liveShell = document.querySelector('#live-shell')!;
        const liveCandidate = document.querySelector('#live-candidate')!;

        expect(core.discover(document).map((candidate) => candidate.element.id)).toEqual([
            'changed-candidate',
            'live-candidate',
            'parent',
            'parent',
            'parent',
        ]);

        changedShell.textContent = 'The first subtree is now ordinary inline prose.';
        const changedText = changedShell.firstChild!;
        const hover = core.resolve(changedText);

        expect(hover).toMatchObject({element: parent, reason: 'generic-inline-run'});
        expect(hover?.nodes).toContain(changedShell);
        expect(hover?.nodes).not.toContain(liveShell);
        expect(
            hover?.nodes?.some((node) => node.nodeType === 1 && (node as Element).contains(liveCandidate)),
            'The refreshed parent run must not overlap the still-live descendant candidate',
        ).toBe(false);

        const dirtyCandidates = core.discover(parent);
        const dirtyRun = dirtyCandidates.find((candidate) =>
            candidate.element === parent && candidate.nodes?.includes(changedShell));
        expect(dirtyCandidates.find((candidate) => candidate.element === liveCandidate)).toBeDefined();
        expect(dirtyRun).toMatchObject({element: parent, reason: 'generic-inline-run'});
        expect(dirtyRun?.nodes).toEqual(hover?.nodes);
        expect(core.resolve(changedText)?.nodes).toEqual(dirtyRun?.nodes);
    });

    it('bounds the hover-only candidate-subtree probe before conservatively splitting a run', () => {
        const nested = `${'<span>'.repeat(600)}Deep inline text${'</span>'.repeat(600)}`;
        const {document} = parseHTML(`<html><body><main><div id="parent">
            Direct parent text <span id="deep-wrapper">${nested}</span>
        </div></main></body></html>`);
        let decisions = 0;
        const core = createTranslationCore({
            url: new URL('https://example.test'),
            adapters: [{
                id: 'hover-budget',
                matches: () => true,
                decide: () => {
                    decisions += 1;
                    return {kind: 'pass'} as const;
                },
            }],
        });
        const parent = document.querySelector('#parent')!;
        const wrapper = document.querySelector('#deep-wrapper')!;
        const directText = Array.from(parent.childNodes).find((node) =>
            node.nodeType === 3 && node.textContent?.includes('Direct parent text'))!;
        const candidate = core.resolve(directText);

        expect(candidate).toMatchObject({element: parent, reason: 'generic-inline-run'});
        expect(candidate?.nodes).toEqual([directText]);
        expect(candidate?.nodes).not.toContain(wrapper);
        expect(decisions).toBeLessThan(400);
    });

    it.each(['main', 'article', 'section', 'div'])('never reparents display:contents <%s> regions', (tag) => {
        const {document, core} = page(`
            <div id="layout">Parent before
                <${tag} id="semantic" style="display:contents">
                    Semantic before <strong id="direct">direct text</strong>
                    <p id="child">Nested paragraph.</p>
                    Semantic after
                </${tag}>
                Parent after <p id="sibling">Sibling paragraph.</p>
            </div>
        `);
        const view = document.defaultView!;
        Object.defineProperty(view, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({
                display: element.getAttribute('style')?.includes('display:contents') ? 'contents' :
                    ['P', 'DIV'].includes(element.tagName) ? 'block' : 'inline',
            }),
        });
        const semantic = document.querySelector('#semantic')!;
        const child = document.querySelector('#child')!;
        const direct = document.querySelector('#direct')!;
        const layout = document.querySelector('#layout')!;
        const candidates = core.discover(document);
        const semanticRuns = candidates.filter((candidate) => candidate.element === semantic && candidate.nodes);
        const layoutRuns = candidates.filter((candidate) => candidate.element === layout && candidate.nodes);

        expect(candidates.some((candidate) => candidate.nodes?.includes(semantic as ChildNode))).toBe(false);
        expect(candidates.find((candidate) => candidate.element === child)).toBeDefined();
        expect(layoutRuns.map((candidate) => candidate.nodes?.map((node) => node.textContent).join('').trim()))
            .toEqual(['Parent before', 'Parent after']);
        expect(semanticRuns).toHaveLength(2);
        expect(semanticRuns.map((candidate) => candidate.nodes?.map((node) => node.textContent).join('').trim()))
            .toEqual(['Semantic before direct text', 'Semantic after']);
        expect(core.resolve(direct)?.nodes).toEqual(semanticRuns[0]?.nodes);
        expect(core.resolve(child)?.element).toBe(child);
    });

    it('offers lazy discovery steps with the same candidates as synchronous discovery', () => {
        const {document} = parseHTML(`<html><body><main>${Array.from({length: 200}, (_, index) =>
            `<p id="p-${index}">Readable paragraph number ${index} for incremental discovery.</p>`).join('')}</main></body></html>`);
        let decisions = 0;
        const countingAdapter = {
            id: 'counting',
            matches: () => true,
            decide: () => {
                decisions += 1;
                return {kind: 'pass'} as const;
            },
        };
        const core = createTranslationCore({
            url: new URL('https://example.test'),
            adapters: [countingAdapter],
        });
        const steps = core.discoverSteps(document);
        const first = steps.next();

        expect(first.done).toBe(false);
        expect(decisions).toBeLessThan(100);

        const incremental = [first.value, ...steps]
            .flatMap((step) => step?.candidate ? [step.candidate.element.id] : []);
        expect(incremental).toEqual(core.discover(document).map((candidate) => candidate.element.id));
        expect(incremental).toHaveLength(200);
    });

    it.each(['content', 'all'] as const)('增量 %s 发现暂停时重挂 ShadowRoot 根节点，每个原文节点只访问和产出一次', scope => {
        const {document} = parseHTML('<html><body><main><article-host></article-host></main></body></html>');
        const shadow = document.querySelector('article-host')!.attachShadow({mode: 'open'});
        shadow.innerHTML = '<section><p id="first">First readable source paragraph.</p></section><p id="moved">Second readable source paragraph.</p>';
        const section = shadow.querySelector('section')!;
        const firstParagraph = shadow.querySelector('#first')!;
        const moved = shadow.querySelector('#moved')!;
        const core = new TranslationCandidateCore({scope, adapters: []});
        const steps = core.discoverSteps(shadow);
        const first = steps.next();
        expect(first.done).toBe(false);
        expect(first.value).toMatchObject({element: section, phase: 'enter'});
        // 根列表已取快照；真实 DOM 在帧预算让出后把另一个根移入当前子树。
        section.appendChild(moved);
        const observed = [first.value, ...steps];
        for (const element of [firstParagraph, moved]) {
            expect(observed.filter(step => step?.element === element && step.phase === 'enter')).toHaveLength(1);
            expect(observed.filter(step => step?.candidate?.element === element)).toHaveLength(1);
        }
        expect(observed.flatMap(step => step?.candidate ? [step.candidate.element] : []))
            .toEqual([firstParagraph, moved]);
        expect(section.children).toHaveLength(2);
        expect(moved.parentNode).toBe(section);
        expect(firstParagraph.textContent).toBe('First readable source paragraph.');
        expect(moved.textContent).toBe('Second readable source paragraph.');
    });

    it('bounds one readability probe on an extremely wide subtree', () => {
        const {document} = parseHTML(`<html><body><div id="wide">${
            Array.from({length: 5_000}, () => '<span></span>').join('')
        }</div></body></html>`);
        const wide = document.querySelector('#wide')!;
        let inspectedElements = 0;

        expect(hasMeaningfulTranslationTextInNodes([wide], () => {
            inspectedElements += 1;
            return false;
        })).toBe(false);
        expect(inspectedElements).toBeLessThanOrEqual(2_100);
    });

    it('conservatively prunes adversarial ancestor depth without climbing the entire tree', () => {
        const {document} = parseHTML('<html><body><main id="root"></main></body></html>');
        const root = document.querySelector('#root')!;
        let parent = root;
        for (let index = 0; index < maxComposedAncestorDepth + 100; index += 1) {
            const child = document.createElement('div');
            parent.appendChild(child);
            parent = child;
        }
        parent.textContent = 'Readable text at an adversarial depth.';
        let adapterDecisions = 0;
        const core = createTranslationCore({
            url: new URL('https://example.test'),
            adapters: [{
                id: 'depth-short-circuit',
                matches: () => true,
                decide: () => {
                    adapterDecisions += 1;
                    return {kind: 'pass'} as const;
                },
            }],
        });

        expect(evaluateHardGuard(parent)).toMatchObject({
            prune: true,
            reason: 'ancestor-depth-limit',
        });
        expect(core.resolve(parent.firstChild)).toBeNull();
        expect(adapterDecisions).toBe(0);
    });

    it('shares text ancestor protection across one adversarially deep discovery', () => {
        const {document} = parseHTML('<html><body><main id="root"></main></body></html>');
        const depth = maxComposedAncestorDepth + 100;
        let parent = document.querySelector('#root')!;
        for (let index = 0; index < depth; index += 1) {
            const child = document.createElement('div');
            parent.appendChild(child);
            parent = child;
        }
        parent.textContent = 'Readable text beyond the conservative depth limit.';
        let protectionChecks = 0;
        const core = createTranslationCore({
            url: new URL('https://example.test'),
            adapters: [{
                id: 'protection-counter',
                matches: () => true,
                decide: () => ({kind: 'pass'}),
                shouldStayOriginal: () => {
                    protectionChecks += 1;
                    return false;
                },
            }],
        });

        expect(core.discover(document)).toEqual([]);
        expect(protectionChecks).toBeLessThan(depth * 4);
    });

    it('shares hover guard and adapter ancestry across one deep candidate miss', () => {
        const depth = 450;
        const {document} = parseHTML('<html><body><header id="root"></header></body></html>');
        const view = document.defaultView!;
        const originalStyleDescriptor = Object.getOwnPropertyDescriptor(view, 'getComputedStyle');
        let styleChecks = 0;
        Object.defineProperty(view, 'getComputedStyle', {
            configurable: true,
            value: () => {
                styleChecks += 1;
                return {display: 'inline', visibility: 'visible'};
            },
        });

        let parent = document.querySelector('#root')!;
        for (let index = 0; index < depth; index += 1) {
            const child = document.createElement('span');
            parent.appendChild(child);
            parent = child;
        }
        parent.textContent = 'x';

        let adapterDecisions = 0;
        const core = createTranslationCore({
            url: new URL('https://example.test'),
            adapters: [{
                id: 'hover-ancestry-counter',
                matches: () => true,
                decide: () => {
                    adapterDecisions += 1;
                    return {kind: 'pass'} as const;
                },
            }],
        });

        try {
            expect(core.resolve(parent.firstChild)).toBeNull();
        } finally {
            if (originalStyleDescriptor) {
                Object.defineProperty(view, 'getComputedStyle', originalStyleDescriptor);
            } else {
                Reflect.deleteProperty(view, 'getComputedStyle');
            }
        }
        expect(adapterDecisions).toBeLessThanOrEqual(depth + 3);
        expect(styleChecks).toBeLessThanOrEqual(depth * 2 + 6);
    });

    it('does not climb from structural chrome into an app-shell container', () => {
        const {document, core} = page(`
            <main id="app-shell"><header><p id="page-description">A header description.</p></header>
            <section><p id="article-copy">Actual article prose.</p></section></main>
        `);

        expect(core.resolve(document.querySelector('#page-description'))).toBeNull();
        expect(core.resolve(document.querySelector('#article-copy'))?.element.id).toBe('article-copy');
        expect(core.discover(document).map((item) => item.element.id)).toEqual(['article-copy']);
    });

    it('inherits translate=no and contenteditable hard guards', () => {
        const ids = candidateIds(parseHTML(`
            <html><body><main>
                <section translate="no"><p id="no-translate">Do not translate this sentence.</p></section>
                <div contenteditable="true"><p id="editor">Editable sentence.</p></div>
                <p id="allowed">Translate this ordinary sentence.</p>
            </main></body></html>
        `).document);

        expect(ids).toEqual(['allowed']);
    });

    it('issue #498：Weglot 在 <html> 根节点设置 translate=no 时全文翻译仍可发现正文', () => {
        // mapbox.com（Webflow + Weglot）会在文档根节点注入 <html translate="no">，
        // 这是框架级防护而非局部保护；根表面的该标记不应把整页判成 inherited-no-translate。
        const {document} = parseHTML(`
            <html translate="no"><body><main>
                <h2 id="title">About Tripadvisor</h2>
                <p id="body-copy">As the world's largest travel guidance platform.</p>
                <section translate="no"><p id="local-protected">Do not translate this local section.</p></section>
            </main></body></html>
        `);
        const ids = candidateIds(document);

        // 根节点标记被放行：正文可翻译；但真正的局部 translate=no 容器仍被保护。
        expect(ids).toEqual(expect.arrayContaining(['title', 'body-copy']));
        expect(ids).not.toContain('local-protected');
    });

    it('issue #498：仅文档根表面（<html>/<body>）的 no-translate 标记被识别为框架级外壳', () => {
        const {document} = parseHTML(`
            <html translate="no"><body class="notranslate">
                <main><section translate="no"><p id="p">x</p></section></main>
            </body></html>
        `);
        const root = document.documentElement;
        const body = document.body;
        const section = document.querySelector('section')!;

        expect(isDocumentSurfaceNoTranslateShell(root)).toBe(true);
        expect(isDocumentSurfaceNoTranslateShell(body)).toBe(true);
        expect(isDocumentSurfaceNoTranslateShell(section)).toBe(false);

        // 根表面不再触发整树裁剪，但嵌套的 translate=no 容器仍返回 inherited-no-translate。
        expect(evaluateHardGuard(root).prune).toBe(false);
        expect(evaluateHardGuard(section)).toMatchObject({prune: true, reason: 'inherited-no-translate'});
    });

    it('keeps full-page discovery strict while allowing explicit translation through a body-level app shell', () => {
        const {document, core} = page(`
            <div id="app" class="notranslate">
                <main><article><p id="content">Readable application content.</p>
                    <div class="notranslate"><p id="protected">Protected local content.</p></div>
                </article></main>
            </div>
        `);
        const content = document.querySelector('#content') as HTMLElement;
        const source = content.firstChild;
        if (!source) throw new Error('hover fixture text is missing');

        expect(core.discover(document)).toEqual([]);
        expect(core.inspect(content).candidate).toBeNull();
        expect(core.resolve(document.querySelector('#app'))).toBeNull();
        expect(core.resolve(source)).toMatchObject({
            element: content,
            kind: 'content',
            allowTopLevelApplicationShell: true,
        });
        expect(extractTranslationText(
            content,
            core.shouldStayOriginal,
            undefined,
            {allowTopLevelApplicationShell: true, protectedElement: content},
        )).toBe('Readable application content.');

        Object.defineProperty(document, 'elementFromPoint', {
            configurable: true,
            value: () => content,
        });
        expect(core.resolveAtPoint(document, 1, 2)).toMatchObject({
            element: content,
            allowTopLevelApplicationShell: true,
        });

        const local = document.querySelector('#protected') as HTMLElement;
        expect(core.resolve(local.firstChild)).toBeNull();

        const {document: nestedDocument, core: nestedCore} = page(`
            <div id="outer">
                <div class="notranslate"><p id="nested">Nested protected content.</p></div>
            </div>
        `);
        expect(nestedCore.resolve(nestedDocument.querySelector('#nested')?.firstChild)).toBeNull();
    });

    it('refines an oversized unstructured hover target into a bounded visual text chunk', () => {
        const sentences = Array.from({length: 120}, (_, index) =>
            `Sentence ${index} explains how the document keeps its readable context intact.`).join(' ');
        const {document, core} = page(`<main><div id="long-text">${sentences}</div></main>`);
        const owner = document.querySelector('#long-text')!;
        const text = owner.firstChild! as Text;
        const previous = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        const previousCreateRange = Object.getOwnPropertyDescriptor(document, 'createRange');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: text, offset: Math.floor(text.length / 2)}),
        });
        Object.defineProperty(document, 'createRange', {
            configurable: true,
            value: () => {
                let startContainer: Text | null = null;
                let endContainer: Text | null = null;
                let startOffset = 0;
                let endOffset = 0;
                return {
                    get startContainer() { return startContainer; },
                    get endContainer() { return endContainer; },
                    get startOffset() { return startOffset; },
                    get endOffset() { return endOffset; },
                    setStart(node: Text, offset: number) { startContainer = node; startOffset = offset; },
                    setEnd(node: Text, offset: number) { endContainer = node; endOffset = offset; },
                    getClientRects: () => [],
                    toString: () => text.nodeValue!.slice(startOffset, endOffset),
                } as unknown as Range;
            },
        });
        try {
            expect(findTextPointAtPoint(document, 10, 20)).toMatchObject({node: text, offset: Math.floor(text.length / 2)});
            const inspected = core.inspect(owner).candidate!;
            expect(resolveVisualTranslationRange(inspected, document, 10, 20, core.shouldStayOriginal)).not.toBeNull();
            const candidate = core.resolveAtPoint(document, 10, 20);
            expect(candidate).toMatchObject({element: owner, reason: 'visual-text-chunk'});
            expect(candidate?.visualRange?.startContainer).toBe(text);
            expect(candidate?.visualRange?.endContainer).toBe(text);
            const range = document.createRange();
            range.setStart(candidate!.visualRange!.startContainer, candidate!.visualRange!.startOffset);
            range.setEnd(candidate!.visualRange!.endContainer, candidate!.visualRange!.endOffset);
            expect(range.toString().length).toBeLessThan(text.length);
            expect(range.toString()).toContain('Sentence');
        } finally {
            if (previous) Object.defineProperty(document, 'caretPositionFromPoint', previous);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
            if (previousCreateRange) Object.defineProperty(document, 'createRange', previousCreateRange);
            else Reflect.deleteProperty(document, 'createRange');
        }
    });

    it('超大容器尾部的悬浮范围保留命中附近的正文而不是退回整块', () => {
        const {document} = page('<main><div id="wide-hover"></div></main>');
        const owner = document.querySelector<HTMLElement>('#wide-hover')!;
        for (let index = 0; index < 5000; index++) {
            const span = document.createElement('span');
            span.textContent = `Earlier paragraph ${index}. `; owner.append(span);
        }
        const value = Array.from({length: 120}, (_, index) => `Target sentence ${index} keeps its local reading context. `).join('');
        const text = document.createTextNode(value); owner.append(text);
        const caret = value.indexOf('Target sentence 60');
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true,
            value: () => ({offsetNode: text, offset: caret})});
        const restoreRange = installRangeStub(document, text);
        try {
            const result = resolveVisualTranslationRange({element: owner, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20);
            expect(result).not.toBeNull();
            expect(result?.sourceText).toContain('Target sentence 60');
            expect(result?.sourceText.length).toBeLessThanOrEqual(1600);
            expect(result?.range.startContainer).toBe(text);
            expect(result?.range.endContainer).toBe(text);
            expect(result?.range.startOffset).toBeLessThanOrEqual(caret);
            expect(result?.range.endOffset).toBeGreaterThan(caret);
        } finally { restoreRange(); }
    });

    it.each([1, 150])('悬浮范围的节点预算覆盖空文本而不是扫描全部稠密空节点（命中长度 %s）', repetitions => {
        const {document} = page('<main><div id="empty-hover"></div></main>');
        const owner = document.querySelector<HTMLElement>('#empty-hover')!;
        const text = document.createTextNode('Readable sentence with nearby context. '.repeat(repetitions)); owner.append(text);
        let reads = 0;
        for (let index = 0; index < 20000; index++) {
            const empty = document.createTextNode('');
            Object.defineProperty(empty, 'data', {configurable: true, get: () => {reads++; return '';}});
            owner.append(empty);
        }
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true,
            value: () => ({offsetNode: text, offset: Math.min(text.length - 1, 2000)})});
        const restoreRange = installRangeStub(document, text);
        try {
            const result = resolveVisualTranslationRange({element: owner, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20);
            expect(result?.sourceText).toContain('Readable sentence');
            expect(reads).toBeLessThanOrEqual(8192);
        } finally { restoreRange(); }
    });

    it('真实分词遇到超长单词时仍将悬浮范围限制在 1600 字符', () => {
        const value = 'a'.repeat(2500) + ' ' + 'Nearby context '.repeat(400);
        const {document} = page(`<main><div id="long-token">${value}</div></main>`);
        const owner = document.querySelector<HTMLElement>('#long-token')!;
        const text = owner.firstChild as Text;
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true,
            value: () => ({offsetNode: text, offset: 500})});
        const restoreRange = installRangeStub(document, text);
        try {
            const result = resolveVisualTranslationRange({element: owner, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20);
            expect(result).not.toBeNull();
            expect(result!.sourceText.length).toBeLessThanOrEqual(1600);
            expect(result!.range.startOffset).toBeLessThanOrEqual(500);
            expect(result!.range.endOffset).toBeGreaterThan(500);
        } finally { restoreRange(); }
    });

    it.each([100, 25000, 44000])('超大单一文本节点的局部范围映射回原始偏移（命中 %s）', caret => {
        const value = 'First local sentence for the hovered reader. '.repeat(1000);
        const {document} = page(`<main><div id="giant-text">${value}<em>Adjacent inside source.</em></div><span>Outside source.</span></main>`);
        const owner = document.querySelector<HTMLElement>('#giant-text')!;
        const text = owner.firstChild as Text;
        const original = owner.textContent;
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true,
            value: () => ({offsetNode: text, offset: caret})});
        const restoreRange = installRangeStub(document, text);
        try {
            const result = resolveVisualTranslationRange({element: owner, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20);
            expect(result).not.toBeNull();
            expect(result!.sourceText.length).toBeLessThanOrEqual(1600);
            expect(result!.range.startContainer).toBe(text);
            expect(result!.range.endContainer).toBe(text);
            expect(result!.range.startOffset).toBeLessThanOrEqual(caret);
            expect(result!.range.endOffset).toBeGreaterThanOrEqual(caret);
            expect(value.slice(result!.range.startOffset, result!.range.endOffset).trim()).toBe(result!.sourceText);
            expect(owner.textContent).toBe(original);
        } finally { restoreRange(); }
    });

    it.each([0, 1])('超大 Unicode 文本尾部的窗口起点对齐后仍包含末尾命中（距末尾 %s）', distance => {
        const value = 'a'.repeat(10000) + '🙂' + 'b'.repeat(16383);
        const {document} = page(`<main><div id="unicode-tail">${value}</div></main>`);
        const owner = document.querySelector<HTMLElement>('#unicode-tail')!;
        const text = owner.firstChild as Text;
        const caret = value.length - distance;
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true,
            value: () => ({offsetNode: text, offset: caret})});
        const restoreRange = installRangeStub(document, text);
        try {
            const result = resolveVisualTranslationRange({element: owner, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20);
            expect(result).not.toBeNull();
            expect(result!.range.endOffset).toBe(value.length);
            expect(result!.range.startOffset).toBeLessThanOrEqual(caret);
            expect(result!.sourceText.length).toBeLessThanOrEqual(1600);
            expect(result!.sourceText).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
        } finally { restoreRange(); }
    });

    it('邻接的巨大文本只加入预算内的片段，前后跨层遍历与代理对保持一致', () => {
        const {document} = page('<main><div id="neighbor-window"><span id="prefix"></span><em id="anchor"></em><span><b id="suffix"></b></span></div></main>');
        const owner = document.querySelector<HTMLElement>('#neighbor-window')!;
        document.querySelector('#prefix')!.textContent = 'p'.repeat(8193) + '🙂' + 'x'.repeat(8191);
        const value = 'Target paragraph keeps readable context. '.repeat(120);
        document.querySelector('#anchor')!.textContent = value;
        document.querySelector('#suffix')!.textContent = 'Later paragraph continues the context. '.repeat(1000);
        const text = document.querySelector('#anchor')!.firstChild as Text;
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true,
            value: () => ({offsetNode: text, offset: 1200})});
        const restoreRange = installRangeStub(document, text);
        const before = owner.innerHTML;
        try {
            const result = resolveVisualTranslationRange({element: owner, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20);
            expect(result?.sourceText).toContain('Target paragraph');
            expect(result?.range.startContainer).toBe(text);
            expect(result?.range.endContainer).toBe(text);
            expect(result?.sourceText).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
            expect(owner.innerHTML).toBe(before);
        } finally { restoreRange(); }
    });

    it.each(['', 'Small readable paragraph.'])('有效光标命中空或小范围正文时不创建视觉分块（%s）', value => {
        const {document} = page('<main><div id="small-range"></div></main>');
        const owner = document.querySelector<HTMLElement>('#small-range')!;
        const text = document.createTextNode(value); owner.append(text);
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true,
            value: () => ({offsetNode: text, offset: 0})});
        expect(resolveVisualTranslationRange({element: owner, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20)).toBeNull();
    });

    it('命中前一个文本末尾时仍可选择后续长句，短行内节点可以保留上下文', () => {
        const {document} = page('<main><div id="adjacent-sentences"></div></main>');
        const owner = document.querySelector<HTMLElement>('#adjacent-sentences')!;
        const first = document.createTextNode('Previous sentence. '.repeat(250));
        const second = document.createTextNode('Following contextual words '.repeat(250));
        owner.append(first, second);
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true,
            value: () => ({offsetNode: first, offset: first.length})});
        const restoreRange = installRangeStub(document, second);
        try {
            const result = resolveVisualTranslationRange({element: owner, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20);
            expect(result?.sourceText).toContain('Following contextual words');
            expect(result?.sourceText.length).toBeLessThanOrEqual(1600);
            expect(result?.range.startContainer).toBe(second);
        } finally { restoreRange(); }
    });

    it.each([0, 1599, 1600, 1601, 3200, 6000])('无分词支持时悬浮硬边界不拆开代理对（命中 %s）', caret => {
        const value = 'a'.repeat(1599) + '🙂' + 'b'.repeat(1598) + '🙃' + 'c'.repeat(4000);
        const {document} = page(`<main><div id="unicode-chunk">${value}</div></main>`);
        const owner = document.querySelector<HTMLElement>('#unicode-chunk')!;
        const text = owner.firstChild as Text;
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true,
            value: () => ({offsetNode: text, offset: caret})});
        const previous = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
        Object.defineProperty(Intl, 'Segmenter', {configurable: true, value: undefined});
        const restoreRange = installRangeStub(document, text);
        try {
            const result = resolveVisualTranslationRange({element: owner, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20);
            expect(result).not.toBeNull();
            const selected = value.slice(result!.range.startOffset, result!.range.endOffset);
            expect(selected.length).toBeLessThanOrEqual(1600);
            expect(selected).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
            expect(result!.range.startOffset).toBeLessThanOrEqual(caret);
            expect(result!.range.endOffset).toBeGreaterThan(caret);
        } finally {
            restoreRange();
            if (previous) Object.defineProperty(Intl, 'Segmenter', previous);
            else Reflect.deleteProperty(Intl, 'Segmenter');
        }
    });

    it('falls back when sentence segmentation is unavailable and splits a long sentence safely', () => {
        const source = `Intro sentence. ${Array.from({length: 900}, (_, index) => `word${index}`).join(' ')}`;
        const {document, core} = page(`<main><div id="long-sentence">${source}</div></main>`);
        const owner = document.querySelector('#long-sentence')!;
        const text = owner.firstChild! as Text;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        const previousSegmenter = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: text, offset: Math.floor(text.length / 2)}),
        });
        Object.defineProperty(Intl, 'Segmenter', {
            configurable: true,
            value: class { constructor() { throw new Error('segmenter unavailable'); } },
        });
        const restoreRange = installRangeStub(document, text);
        try {
            const candidate = core.resolveAtPoint(document, 10, 20);
            expect(candidate).toMatchObject({element: owner, reason: 'visual-text-chunk'});
            expect(candidate?.visualSourceText?.length).toBeLessThan(source.length);
        } finally {
            restoreRange();
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
            if (previousSegmenter) Object.defineProperty(Intl, 'Segmenter', previousSegmenter);
            else Reflect.deleteProperty(Intl, 'Segmenter');
        }
    });

    it('keeps a visual blank-line boundary and grows the first sentence group forward', () => {
        const beforeBreak = Array.from({length: 3}, (_, index) =>
            `Visual sentence ${index} describes the first visual paragraph clearly.`).join(' ');
        const afterBreak = Array.from({length: 70}, (_, index) =>
            `Visual sentence ${index + 3} describes the second visual paragraph clearly.`).join(' ');
        const source = `${beforeBreak}\n\n${afterBreak}`;
        const {document, core} = page(`<main><div id="visual-paragraphs">${source}</div></main>`);
        const owner = document.querySelector('#visual-paragraphs')!;
        const text = owner.firstChild! as Text;
        const breakOffset = beforeBreak.length;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: text, offset: 1}),
        });
        const restoreRange = installRangeStub(document, text, (startOffset) =>
            startOffset > breakOffset
                ? [{top: 102, bottom: 112, height: 10}, {top: 100, bottom: 110, height: 10}]
                : [{top: 2, bottom: 12, height: 10}, {top: 0, bottom: 10, height: 10}],
        );
        try {
            const candidate = core.resolveAtPoint(document, 10, 20);
            expect(candidate).toMatchObject({element: owner, reason: 'visual-text-chunk'});
            expect(candidate?.visualSourceText).toContain('Visual sentence 0');
            expect(candidate?.visualSourceText).not.toContain('Visual sentence 3');
        } finally {
            restoreRange();
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
        }
    });

    it('chooses a following sentence when the caret falls in an unsegmented prefix', () => {
        const prefix = 'Leading prefix.';
        const source = `${prefix} ${Array.from({length: 800}, (_, index) =>
            `Following word ${index}`).join(' ')}.`;
        const {document, core} = page(`<main><div id="prefix-gap">${source}</div></main>`);
        const owner = document.querySelector('#prefix-gap')!;
        const text = owner.firstChild! as Text;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        const previousSegmenter = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: text, offset: 0}),
        });
        Object.defineProperty(Intl, 'Segmenter', {
            configurable: true,
            value: class {
                segment(value: string) { return [{index: prefix.length + 1, segment: value.slice(prefix.length + 1)}]; }
            },
        });
        const restoreRange = installRangeStub(document, text);
        try {
            const candidate = core.resolveAtPoint(document, 10, 20);
            expect(candidate).toMatchObject({element: owner, reason: 'visual-text-chunk'});
            expect(candidate?.visualSourceText).not.toContain(prefix);
        } finally {
            restoreRange();
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
            if (previousSegmenter) Object.defineProperty(Intl, 'Segmenter', previousSegmenter);
            else Reflect.deleteProperty(Intl, 'Segmenter');
        }
    });

    it('fails open to the ordinary candidate when DOM Range boundaries are unavailable', () => {
        const source = Array.from({length: 120}, (_, index) =>
            `Sentence ${index} explains how the document keeps its readable context intact.`).join(' ');
        const {document, core} = page(`<main><div id="unsupported-range">${source}</div></main>`);
        const owner = document.querySelector('#unsupported-range')!;
        const text = owner.firstChild! as Text;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: text, offset: Math.floor(text.length / 2)}),
        });
        try {
            expect(core.resolveAtPoint(document, 10, 20)).toMatchObject({element: owner, reason: 'generic-readable-block'});
        } finally {
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
        }
    });

    it('keeps protected and earlier text entries outside a visual range across inline markup', () => {
        const first = Array.from({length: 500}, (_, index) => `first${index}`).join(' ');
        const second = Array.from({length: 500}, (_, index) => `second${index}`).join(' ');
        const {document, core} = page(`<main><div id="multi-entry"><span>${first}</span><span>${second}</span></div></main>`);
        const owner = document.querySelector('#multi-entry')!;
        const text = owner.lastElementChild!.firstChild! as Text;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: text, offset: 10}),
        });
        const restoreRange = installRangeStub(document, text);
        try {
            const candidate = core.resolveAtPoint(document, 10, 20);
            expect(candidate).toMatchObject({element: owner, reason: 'visual-text-chunk'});
            expect(candidate?.visualRange?.startContainer).toBe(text);
            expect(candidate?.visualSourceText).toMatch(/^second/u);
        } finally {
            restoreRange();
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
        }
    });

    it('handles layout metric failures without losing the bounded text range', () => {
        const source = Array.from({length: 120}, (_, index) =>
            `Metric sentence ${index} remains readable when geometry is unavailable.`).join(' ');
        const {document, core} = page(`<main><div id="metric-failure">${source}</div></main>`);
        const owner = document.querySelector('#metric-failure')!;
        const text = owner.firstChild! as Text;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: text, offset: 1}),
        });
        const restoreRange = installRangeStub(document, text, () => { throw new Error('layout unavailable'); });
        try {
            expect(core.resolveAtPoint(document, 10, 20)).toMatchObject({element: owner, reason: 'visual-text-chunk'});
        } finally {
            restoreRange();
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
        }
    });

    it('falls back when caret or text-entry support cannot provide a visual range', () => {
        const source = Array.from({length: 120}, (_, index) =>
            `Fallback sentence ${index} remains readable in the large container.`).join(' ');
        const {document, core} = page(`<main><div id="no-caret">${source}</div><p id="outside">Outside text.</p></main>`);
        const owner = document.querySelector('#no-caret')!;
        const outside = document.querySelector('#outside')!.firstChild!;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: outside, offset: 0}),
        });
        const restoreRange = installRangeStub(document, owner.firstChild! as Text);
        try {
            const inspected = core.inspect(owner).candidate!;
            expect(resolveVisualTranslationRange(inspected, document, 10, 20, core.shouldStayOriginal)).toBeNull();
        } finally {
            restoreRange();
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
        }
    });

    it('returns no visual range for unsupported DOM traversal, whitespace-only source, or an oversized scan', () => {
        const fakeElement = Object.assign(Object.create(null), {tagName: 'DIV', ownerDocument: {}}) as HTMLElement;
        expect(resolveVisualTranslationRange({element: fakeElement, kind: 'content', reason: 'generic-readable-block'}, {} as Document, 0, 0)).toBeNull();

        const {document} = page(`<main><div id="spaces">${' '.repeat(5000)}</div></main>`);
        const spaces = document.querySelector<HTMLElement>('#spaces')!;
        const text = spaces.firstChild! as Text;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: text, offset: 0}),
        });
        const restoreRange = installRangeStub(document, text);
        try {
            expect(resolveVisualTranslationRange({element: spaces, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20)).toBeNull();
        } finally {
            restoreRange();
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
        }

        const oversized = document.createElement('div');
        oversized.textContent = 'x'.repeat(16_385);
        document.body.append(oversized);
        expect(resolveVisualTranslationRange({element: oversized, kind: 'content', reason: 'generic-readable-block'}, document, 10, 20)).toBeNull();
    });

    it('fails closed when a live range throws while setting its boundaries', () => {
        const source = Array.from({length: 120}, (_, index) =>
            `Range sentence ${index} remains readable in the large container.`).join(' ');
        const {document, core} = page(`<main><div id="throwing-range">${source}</div></main>`);
        const owner = document.querySelector('#throwing-range')!;
        const text = owner.firstChild! as Text;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        const previousRange = Object.getOwnPropertyDescriptor(document, 'createRange');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: text, offset: 1}),
        });
        Object.defineProperty(document, 'createRange', {
            configurable: true,
            value: () => ({
                setStart() { throw new Error('range boundary unavailable'); },
                setEnd() { return undefined; },
            } as unknown as Range),
        });
        try {
            expect(resolveVisualTranslationRange(core.inspect(owner).candidate!, document, 10, 20, core.shouldStayOriginal)).toBeNull();
        } finally {
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
            if (previousRange) Object.defineProperty(document, 'createRange', previousRange);
            else Reflect.deleteProperty(document, 'createRange');
        }
    });

    it('preserves inline code/no-translate text without rejecting the outer prose', () => {
        const {document, core} = page(`
            <main><p id="issue-127">Set <code class="notranslate">xxx</code> to enable the feature safely.</p></main>
        `);
        const paragraph = document.querySelector('#issue-127')!;

        expect(core.discover(document).map((item) => item.element)).toContain(paragraph);
        expect(extractTranslationText(paragraph, core.shouldStayOriginal)).toBe('Set to enable the feature safely.');
        expect(core.resolve(document.querySelector('code'))?.element).toBe(paragraph);
    });

    it('保护 Scribble 的 Racket 代码表格并保留相邻正文和普通表格', () => {
        const {document, core} = page(`
            <main><p id="before">These definitions describe the program.</p>
                <table id="code" class="RktBlk"><tbody><tr><td id="code-line">
                    <span class="RktPn">(</span><span class="RktSym">define-type</span>
                    <span class="RktSym">MisspelledAnimal</span><span class="RktPn">)</span>
                </td></tr></tbody></table>
                <table id="ordinary"><tbody><tr><td id="ordinary-cell">Animal description in ordinary prose.</td></tr></tbody></table>
                <div id="similar" class="RktBlk">This ordinary block shares a class name.</div>
                <p id="after">The explanation continues after the example.</p>
            </main>
        `, 'https://cs.brown.edu/courses/cs173/2012/book/Introduction.html');
        const code = document.querySelector<HTMLElement>('#code')!;
        const source = code.outerHTML;
        const originalNodes = [...code.querySelectorAll('*')];
        for (let pass = 0; pass < 2; pass += 1) {
            const candidates = core.discover(document);
            expect(candidates.some((candidate) => candidate.element === code || code.contains(candidate.element)))
                .toBe(false);
            expect(core.resolve(document.querySelector('#code-line .RktSym')!.firstChild)).toBeNull();
            expect(createTranslationSourceSnapshot(code, core.shouldStayOriginal).slots).toHaveLength(0);
            const ids = candidates.map((candidate) => candidate.element.id);
            expect(ids).toEqual(expect.arrayContaining(['before', 'ordinary-cell', 'similar', 'after']));
            expect(code.outerHTML).toBe(source);
            expect([...code.querySelectorAll('*')]).toEqual(originalNodes);
        }
        code.querySelector('td')!.append(' New code token');
        expect(core.discover(code)).toEqual([]);
        expect(createTranslationSourceSnapshot(code, core.shouldStayOriginal).slots).toHaveLength(0);
    });

    it('保护 Ubuntu manpage 命令语法和任意命令名称，同时翻译解释正文', () => {
        const {document, core} = page(`
            <div id="main-content"><h1 id="command-title">apt</h1></div>
            <main><div id="manpage-content">
                <h2 id="synopsis" class="Sh">SYNOPSIS</h2>
                <section id="syntax" class="Sh mp-section"><p class="Pp HP"><b>apt</b> [<b>--help</b>] [<i>future_option</i>]</p></section>
                <h2 id="description" class="Sh">DESCRIPTION</h2>
                <section id="body" class="Sh mp-section">
                    <p id="intro" class="Pp"><b>apt</b> provides a package management interface.</p>
                    <p id="command-label" class="Pp"><b>future-command-2027</b> (<a href="tool.8.html"><b>tool</b>(8)</a>)</p>
                    <div id="explanation" class="Bd-indent">Download package information with <b>future-command-2027</b> for <i>package_name</i>.</div>
                    <p id="ordinary" class="Pp">An ordinary paragraph uses the word update naturally.</p>
                </section>
            </div></main>
            <p id="outside">Ordinary <b>bold emphasis</b> remains natural prose.</p>
        `, 'https://manpages.ubuntu.com/manpages/noble/man8/apt.8.html');
        const regions = ['command-title', 'syntax', 'command-label'].map((id) => document.getElementById(id)!);
        const originalHTML = regions.map((node) => node.outerHTML);
        const originalNodes = regions.map((node) => [...node.childNodes]);
        const candidates = core.discover(document);
        expect(candidates.map(({element}) => element.id)).toEqual(expect.arrayContaining(['intro', 'explanation', 'ordinary', 'outside']));
        for (const region of regions) {
            expect(candidates.some(({element}) => element === region || region.contains(element))).toBe(false);
            expect(core.resolve(region.firstChild)).toBeNull();
            expect(core.shouldIgnoreMutation(region)).toBe(true);
            expect(createTranslationSourceSnapshot(region, core.shouldStayOriginal).slots).toEqual([]);
        }
        const intro = document.getElementById('intro')!;
        expect(core.resolve(intro.querySelector('b')!.firstChild)?.element).toBe(intro);
        const introSnapshot = createTranslationSourceSnapshot(intro, core.shouldStayOriginal);
        expect(introSnapshot.slots.map(({source}) => source)).toEqual(['provides a package management interface.']);
        expect(applyTranslationsToSnapshot(introSnapshot, ['提供软件包管理界面。'])).toContain('<b>apt</b>');
        const explanationSnapshot = createTranslationSourceSnapshot(document.getElementById('explanation')!, core.shouldStayOriginal);
        expect(explanationSnapshot.slots.map(({source}) => source).join(' ')).not.toContain('package_name');
        expect(applyTranslationsToSnapshot(explanationSnapshot, explanationSnapshot.slots.map(() => '说明')))
            .toContain('<i>package_name</i>');
        expect(createTranslationSourceSnapshot(document.getElementById('outside')!, core.shouldStayOriginal).slots
            .map(({source}) => source)).toContain('bold emphasis');
        const bodySnapshot = createTranslationSourceSnapshot(document.getElementById('manpage-content')!,
            core.shouldStayOriginal, undefined, undefined, core.shouldOmitFromTranslation);
        expect(bodySnapshot.slots.map(({source}) => source).join(' ')).not.toMatch(/future-command-2027|future_option|--help/u);
        expect(bodySnapshot.clone.querySelector('#syntax')).toBeNull();
        expect(bodySnapshot.clone.querySelector('#command-label')).toBeNull();
        expect(regions.map((node) => node.outerHTML)).toEqual(originalHTML);
        expect(regions.map((node) => [...node.childNodes])).toEqual(originalNodes);
        document.getElementById('body')!.insertAdjacentHTML('beforeend',
            '<p id="late-command" class="Pp"><b>unknown-operation</b></p><div id="late-explanation" class="Bd-indent">This operation explains a future capability.</div>');
        expect(core.discover(document).map(({element}) => element.id)).toContain('late-explanation');
        expect(core.resolve(document.getElementById('late-command')!.firstChild)).toBeNull();
    });

    it.each(['dpkg-query\n  --list', 'future-tool --unknown-option -q'])('按字面标记保留命令选项组合 %s 的 DOM 和译文，不发送给服务', (literal) => {
        const {document, core} = page(`<div id="manpage-content"><section class="Sh"><p id="body">Inspect packages with <b id="literal">${literal}</b> before continuing.</p></section></div>`,
            'https://manpages.ubuntu.com/manpages/noble/man8/apt.8.html');
        const body = document.getElementById('body')!;
        const command = document.getElementById('literal')!;
        const original = command.outerHTML;
        const snapshot = createTranslationSourceSnapshot(body, core.shouldStayOriginal);
        expect(snapshot.slots.map(({source}) => source)).toEqual(['Inspect packages with', 'before continuing.']);
        expect(core.shouldStayOriginal(command)).toBe(true);
        expect(core.shouldOmitFromTranslation(command)).toBe(false);
        const translated = applyTranslationsToSnapshot(snapshot, ['检查软件包，使用', '再继续。']);
        expect(translated).toContain(original);
        expect(command.outerHTML).toBe(original);
        expect(command.textContent).toBe(literal);
        expect(core.resolve(command.firstChild)?.element).toBe(body);
    });

    it('不因紧邻缩进块而剪掉普通说明、前置原文或带命令名的完整句子', () => {
        const introductions = [
            'The following example shows how to configure this command.',
            'Run <b>future-command</b> to continue.',
            '<b>apt</b> provides a package management interface.',
            '<b>apt</b> <a href="guide.html">provides a package management interface</a>.',
            '<span>Ordinary introduction</span>',
            '<b>This is an ordinary quoted explanation.</b>',
            '<i>这些内容是正常的中文说明。</i>',
            '<b>apt</b> <b>provides a package management interface.</b>',
            '<b>apt</b> <i>这是命令的说明文字。</i>',
            '<b>Run the command with --help for additional details.</b>',
            '<b>dpkg-query lists the installed packages.</b>',
        ];
        for (const introduction of introductions) {
            const {document, core} = page(`<div id="manpage-content"><h2 id="description">DESCRIPTION</h2><section class="Sh"><p id="intro" class="Pp">${introduction}</p><div class="Bd-indent"><b>future-command</b> --dry-run</div></section></div>`,
                'https://manpages.ubuntu.com/manpages/noble/man1/future-command.1.html');
            const intro = document.getElementById('intro')!;
            expect(core.shouldStayOriginal(intro)).toBe(false);
            expect(core.shouldOmitFromTranslation(intro)).toBe(false);
            expect(core.shouldIgnoreMutation(intro)).toBe(false);
            expect(core.discover(document).some(({element}) => element === intro), introduction).toBe(true);
            expect(createTranslationSourceSnapshot(intro, core.shouldStayOriginal).slots.length).toBeGreaterThan(0);
        }
    });

    it('仅把平衡括号的命令附注当作标签，并忽略已有扩展副本', () => {
        const labels: Array<[string, boolean]> = [
            ['<b>edit-sources</b> (work-in-progress)', true],
            ['<b>showsrc, depends</b> (summarised in <a href="apt-cache.8.html"><b>apt-cache</b>(8)</a>)', true],
            ['<b>showsrc, depends</b> (summarised in <i>the relevant manual</i>)', true],
            ['<b>future-command</b> (支持中文附注)', true],
            ['<!-- a host comment --> <i>future_option</i>', true],
            ['<b>unknown-operation</b><span data-fr-translation-owned="true">旧译文</span>', true],
            ['<b>unknown-operation</b> (unfinished note', false],
            ['<b>unknown-operation</b> )', false],
            ['<!-- empty placeholder --> ', false],
            ['<b></b>', false],
        ];
        for (const [labelHTML, protectedLabel] of labels) {
            const {document, core} = page(`<div id="manpage-content"><h2 id="description">DESCRIPTION</h2><section class="Sh"><p id="label" class="Pp">${labelHTML}</p><div class="Bd-indent">An explanation of the operation.</div></section></div>`,
                'https://manpages.ubuntu.com/manpages/noble/man8/apt.8.html');
            const label = document.getElementById('label')!;
            expect(core.shouldStayOriginal(label), labelHTML).toBe(protectedLabel);
            expect(core.shouldOmitFromTranslation(label), labelHTML).toBe(protectedLabel);
            expect(core.shouldIgnoreMutation(label), labelHTML).toBe(protectedLabel);
        }
    });

    it('不把 Ubuntu manpage 的命令规则扩散到其他站点或非手册路径', () => {
        const html = '<div id="manpage-content"><h2 id="description">Description</h2><section class="Sh"><p id="label" class="Pp"><b>unknown-command</b></p><div class="Bd-indent">A regular explanation.</div></section></div>';
        for (const url of ['https://example.test/manpages/noble/man8/apt.8.html',
            'https://manpages.ubuntu.com.example.test/manpages/noble/man8/apt.8.html',
            'https://example.manpages.ubuntu.com/manpages/noble/man8/apt.8.html',
            'https://manpages.ubuntu.com/help']) {
            const {document, core} = page(html, url);
            expect(core.shouldStayOriginal(document.getElementById('label')!)).toBe(false);
            expect(core.discover(document).map(({element}) => element.id)).toContain('label');
        }
        const {document, core} = page(html, 'https://manpages.ubuntu.com/manpages/noble/en/man8/apt.8.html');
        expect(core.shouldStayOriginal(document.getElementById('label')!)).toBe(true);
    });

    it('keeps MathJax and KaTeX render trees atomic while translating surrounding prose', () => {
        const {document, core} = page(`
            <main><p id="prose">
                Projection prose remains translatable.
                <span id="preview" class="MathJax_Preview">FORMULA_PREVIEW</span>
                <span id="display" class="MathJax_Display" role="math">
                    <span id="mathjax" class="MathJax"><span id="glyph">out=(x/w,y/w,z/w)</span></span>
                </span>
                <script id="tex-source" type="math/tex; mode=display">out = \\begin{pmatrix} x/w \\ y/w \\ z/w \\end{pmatrix}</script>
                <mjx-container id="mathjax-v3"><span>V_clip=M_projection V_local</span></mjx-container>
                <span id="katex" class="katex"><span>KATEX_RENDERED_FORMULA</span></span>
                The explanation continues.
            </p></main>
        `);
        const prose = document.querySelector('#prose') as HTMLElement;
        const protectedNodes = [
            document.querySelector('#preview')!,
            document.querySelector('#display')!,
            document.querySelector('#mathjax')!,
            document.querySelector('#mathjax-v3')!,
            document.querySelector('#katex')!,
            document.querySelector('#tex-source')!,
        ];
        const originalParents = protectedNodes.map((node) => node.parentNode);
        const candidates = core.discover(document);
        const full = candidates.find((candidate) => candidate.element === prose);

        expect(full).toBeDefined();
        expect(full?.nodes).toBeUndefined();
        expect(candidates.filter((candidate) => protectedNodes.includes(candidate.element))).toEqual([]);
        expect(core.resolve(document.querySelector('#glyph'))?.element).toBe(prose);
        expect(evaluateHardGuard(document.querySelector('#glyph')!).reason).toBe('math-renderer');
        expect(evaluateHardGuard(document.querySelector('#mathjax-v3 span')!).reason).toBe('math-renderer');
        expect(evaluateHardGuard(document.querySelector('#katex span')!).reason).toBe('math-renderer');
        expect(evaluateHardGuard(document.querySelector('#tex-source')!).reason).toBe('protected-tag:script');

        const readable = extractTranslationText(prose, core.shouldStayOriginal).replace(/\s+/gu, ' ').trim();
        const liveSlots = collectLiveTranslationTextSlots(prose, core.shouldStayOriginal);
        const snapshot = createTranslationSourceSnapshot(prose, core.shouldStayOriginal);
        const payload = snapshot.slots.map((slot) => slot.source).join(' ');

        expect(readable).toBe('Projection prose remains translatable. The explanation continues.');
        expect(liveSlots.map((slot) => slot.source).join(' ')).not.toMatch(
            /FORMULA_PREVIEW|out=|begin\{pmatrix\}|V_clip|KATEX_RENDERED_FORMULA/u,
        );
        expect(payload).not.toMatch(/FORMULA_PREVIEW|out=|begin\{pmatrix\}|V_clip|KATEX_RENDERED_FORMULA/u);

        const rendered = applyTranslationsToSnapshot(
            snapshot,
            snapshot.slots.map((slot) => `译:${slot.source}`),
        );
        const {document: renderedDocument} = parseHTML(`<html><body><p>${rendered}</p></body></html>`);
        expect(renderedDocument.querySelector('#display')?.textContent).toContain('out=(x/w,y/w,z/w)');
        // 非展示 TeX 脚本只由宿主公式 renderer 持有，不进入双语克隆；可见公式仍在上方骨架中。
        expect(renderedDocument.querySelector('#tex-source')).toBeNull();
        expect(document.querySelector('#tex-source')?.textContent).toContain('begin{pmatrix}');
        expect(renderedDocument.querySelector('#mathjax-v3')?.textContent).toBe('V_clip=M_projection V_local');
        expect(renderedDocument.querySelector('#katex')?.textContent).toBe('KATEX_RENDERED_FORMULA');

        // 快照和渲染只操作克隆：实时公式 renderer 的身份与父节点保持不变，
        // 以支持恢复和第二轮翻译。
        expect(protectedNodes.map((node) => document.getElementById(node.id))).toEqual(protectedNodes);
        expect(protectedNodes.map((node) => node.parentNode)).toEqual(originalParents);
        expect(core.discover(document).find((candidate) => candidate.element === prose)?.nodes).toBeUndefined();
    });

    it('keeps every nested opt-out subtree out of provider text slots', () => {
        const {document, core} = page(`
            <main><p id="target">Translate this
                <span translate="no">API_SECRET</span>
                <span data-notranslate="true">TOKEN</span>
                <span hidden>HIDDEN_TEXT</span>
                <span contenteditable="true">DRAFT_TEXT</span>
                <code>npm publish --token SECRET</code>
                <a href="/original">linked prose</a>
            </p></main>
        `);
        const target = document.querySelector('#target') as HTMLElement;
        const text = extractTranslationText(target, core.shouldStayOriginal);
        const snapshot = createTranslationSourceSnapshot(target, core.shouldStayOriginal);
        const providerPayload = snapshot.slots.map((slot) => slot.source).join('|');

        expect(text).toContain('Translate this');
        expect(text).toContain('linked prose');
        expect(text).not.toMatch(/API_SECRET|TOKEN|HIDDEN_TEXT|DRAFT_TEXT|npm publish|SECRET/u);
        expect(providerPayload).not.toMatch(/API_SECRET|TOKEN|HIDDEN_TEXT|DRAFT_TEXT|npm publish|SECRET|original/u);

        const rendered = applyTranslationsToSnapshot(
            snapshot,
            snapshot.slots.map((slot) => `译:${slot.source}`),
        );
        const {document: renderedDocument} = parseHTML(`<html><body><p>${rendered}</p></body></html>`);
        expect(renderedDocument.querySelector('code')?.textContent).toBe('npm publish --token SECRET');
        expect(renderedDocument.querySelector('a')?.getAttribute('href')).toBe('/original');
    });

    it('can re-evaluate a synthetic owner without disabling descendant safety guards', () => {
        const {document, core} = page(`
            <span id="synthetic" data-fr-translation-segment="true">
                Visible source
                <span hidden>HIDDEN_TEXT</span>
                <span translate="no">PROTECTED_TEXT</span>
            </span>
        `);
        const synthetic = document.querySelector('#synthetic') as HTMLElement;

        expect(collectLiveTranslationTextSlots(synthetic, core.shouldStayOriginal)).toEqual([]);
        const slots = collectLiveTranslationTextSlots(
            synthetic,
            core.shouldStayOriginal,
            synthetic,
        );

        expect(slots.map((slot) => slot.source)).toEqual(['Visible source']);
        expect(extractTranslationText(synthetic, core.shouldStayOriginal, synthetic)).toBe('Visible source');
    });

    it('applies provider slots to a fresh safe snapshot so current link attributes win', () => {
        const {document, core} = page(`
            <p id="target">Read <a href="/a">the current guide</a>.</p>
        `);
        const target = document.querySelector('#target') as HTMLElement;
        const initial = createTranslationSourceSnapshot(target, core.shouldStayOriginal);
        const sources = initial.slots.map((slot) => slot.source);

        target.querySelector('a')!.setAttribute('href', '/b');
        const fresh = createTranslationSourceSnapshot(target, core.shouldStayOriginal);
        const rendered = applyTranslationsToSnapshot(
            fresh,
            sources.map((source) => `译:${source}`),
        );
        const {document: renderedDocument} = parseHTML(`<html><body>${rendered}</body></html>`);

        expect(fresh.slots.map((slot) => slot.source)).toEqual(sources);
        expect(renderedDocument.querySelector('a')?.getAttribute('href')).toBe('/b');
    });

    it('evaluates provider slots against live external ancestors before cloning', () => {
        const {document} = parseHTML(`
            <html><body><div class="private"><p id="target">Translate this
                <span class="secret">EXTERNAL_SECRET</span> safely.</p></div></body></html>
        `);
        const adapter = createDeclarativeAdapter({
            id: 'external-private-boundary',
            hosts: ['example.test'],
            keepOriginal: [{selector: '.private .secret', reason: 'private'}],
        });
        const core = createTranslationCore({url: new URL('https://example.test'), adapters: [adapter]});
        const snapshot = createTranslationSourceSnapshot(
            document.querySelector('#target') as HTMLElement,
            core.shouldStayOriginal,
        );

        expect(snapshot.slots.map((slot) => slot.source).join('|')).not.toContain('EXTERNAL_SECRET');
        expect(snapshot.clone.querySelector('.secret')?.textContent).toBe('EXTERNAL_SECRET');
    });

    it('round-trips several text slots through one strict provider packet', () => {
        const packet = serializeTranslationSlots(['Click ', 'here', ' to continue.'], 'test_nonce');
        const translated = packet.starts.map((start, index) =>
            `${start}${['点击', '这里', '以继续。'][index]}${packet.ends[index]}`).join('\n');

        expect(parseTranslationSlots(packet, translated)).toEqual(['点击', '这里', '以继续。']);
        expect(parseTranslationSlots(packet, `Provider note\n${translated}`)).toBeNull();
        expect(parseTranslationSlots({...packet, ends: packet.ends.slice(1)}, translated)).toBeNull();
        expect(parseTranslationSlots(
            {payload: packet.payload, starts: ['', packet.starts[1]!, packet.starts[2]!], ends: packet.ends},
            translated,
        )).toBeNull();
        expect(serializeTranslationSlots([
            '___FLUENTREAD_test_nonce_0_BEGIN___ collision',
        ], 'test_nonce').starts[0]).toBe('___FLUENTREAD_test_nonce_1_0_BEGIN___');
        expect(serializeTranslationSlots(['Plain text'], '!!!').starts[0])
            .toBe('___FLUENTREAD_slots_0_BEGIN___');
    });

    it('round-trips the configurable maximum of 32 AI text slots with exact indexed ownership', () => {
        const sources = Array.from({length: 32}, (_, index) => `Source ${index} 👩🏽‍🔬`);
        const translations = sources.map((_, index) => `第${index}段译文。`);
        const packet = serializeTranslationSlots(sources);
        const slots = packet.starts.map((start, index) => `${start}${translations[index]}${packet.ends[index]}`);
        expect(parseTranslationSlots(packet, slots.join('\n'))).toEqual(translations);
        expect(parseTranslationSlots(packet, [...slots.slice(0, 30), slots[31], slots[30]].join('\n'))).toBeNull();
        expect(parseTranslationSlots(packet, slots.slice(0, 31).join('\n'))).toBeNull();
    });

    it('keeps snapshot serialization bounded to live readable slots', () => {
        const {document, core} = page(`
            <main><p id="target">
                Leading source
                <span class="fluent-read-loading">Loading state</span>
                <span data-fr-translation-owned="true">Owned output</span>
                <span translate="no">Do not translate</span>
                trailing source
            </p></main>
        `);
        const target = document.querySelector('#target') as HTMLElement;
        const originalCreateTreeWalker = document.createTreeWalker;
        const snapshot = createTranslationSourceSnapshot(target, core.shouldStayOriginal);
        const rendered = applyTranslationsToSnapshot(snapshot, ['译:leading']);
        const truncationHost = document.createElement('section');
        const clamped = document.createElement('div');
        const leaf = document.createElement('p');
        const getComputedStyle = vi.spyOn(document.defaultView!, 'getComputedStyle').mockImplementation(
            (element: Element) => ({
                webkitLineClamp: element === clamped ? '2' : '',
                getPropertyValue: (property: string) =>
                    element === clamped && property === '-webkit-line-clamp' ? '2' : '',
            }) as CSSStyleDeclaration,
        );

        expect(snapshot.slots.map((slot) => slot.source)).toEqual(['Leading source', 'trailing source']);
        expect(snapshot.clone.querySelector('.fluent-read-loading')).toBeNull();
        expect(snapshot.clone.querySelector('[data-fr-translation-owned="true"]')).toBeNull();
        expect(rendered).toContain('译:leading');
        expect(rendered).toContain('trailing source');
        expect(rendered).toContain('Do not translate');

        Object.defineProperty(document, 'createTreeWalker', {
            configurable: true,
            value: undefined,
        });
        try {
            expect(collectLiveTranslationTextSlots(target, core.shouldStayOriginal)).toEqual([]);
            expect(createTranslationSourceSnapshot(target, core.shouldStayOriginal).slots).toEqual([]);
        } finally {
            Object.defineProperty(document, 'createTreeWalker', {
                configurable: true,
                value: originalCreateTreeWalker,
            });
        }

        truncationHost.append(clamped);
        clamped.append(leaf);
        document.body.append(truncationHost);
        clamped.style.setProperty('-webkit-line-clamp', '2');
        expect(hasActiveTranslationLineClamp(clamped)).toBe(true);
        getComputedStyle.mockRestore();
    });

    it('discovers readable content in an open shadow root', () => {
        const {document, core} = page('<main><article-card id="host"></article-card></main>');
        const host = document.querySelector('#host')!;
        const shadowRoot = host.attachShadow({mode: 'open'});
        shadowRoot.innerHTML = '<section><p id="shadow-prose">A sentence rendered by a web component.</p></section>';

        expect(core.discover(document).map((item) => item.element.id)).toContain('shadow-prose');
        expect(core.resolve(shadowRoot.querySelector('#shadow-prose'))?.element.id).toBe('shadow-prose');
    });

    it('prunes Bilibili comments across nested Shadow DOM without hiding page prose', () => {
        const {document, core} = page(`
            <main>
                <bili-comments id="comments"></bili-comments>
                <p id="page-prose">The surrounding video page remains translatable.</p>
            </main>
        `, 'https://www.bilibili.com/video/BV1ux4y1e73x/');
        const comments = document.querySelector('#comments')!;
        const commentsShadow = comments.attachShadow({mode: 'open'});
        const thread = document.createElement('bili-comment-thread-renderer');
        commentsShadow.append(thread);
        const threadShadow = thread.attachShadow({mode: 'open'});
        const renderer = document.createElement('bili-comment-renderer');
        threadShadow.append(renderer);
        const rendererShadow = renderer.attachShadow({mode: 'open'});
        const richText = document.createElement('bili-rich-text');
        rendererShadow.append(richText);
        const richTextShadow = richText.attachShadow({mode: 'open'});
        const commentText = document.createElement('p');
        commentText.id = 'comment-prose';
        commentText.textContent = 'A Bilibili comment that must remain owned by the site.';
        richTextShadow.append(commentText);

        expect(bilibiliAdapter.matches(new URL('https://www.bilibili.com/video/BV1ux4y1e73x/'))).toBe(true);
        expect(bilibiliAdapter.matches(new URL('https://example.test/video'))).toBe(false);
        expect(core.discover(document).map((candidate) => candidate.element.id)).toContain('page-prose');
        expect(core.discover(document).some((candidate) => candidate.element === commentText)).toBe(false);
        expect(core.resolve(commentText.firstChild)).toBeNull();

        Object.defineProperty(document, 'elementFromPoint', {
            configurable: true,
            value: () => comments,
        });
        Object.defineProperty(commentsShadow, 'elementFromPoint', {
            configurable: true,
            value: () => thread,
        });
        Object.defineProperty(threadShadow, 'elementFromPoint', {
            configurable: true,
            value: () => renderer,
        });
        Object.defineProperty(rendererShadow, 'elementFromPoint', {
            configurable: true,
            value: () => richText,
        });
        Object.defineProperty(richTextShadow, 'elementFromPoint', {
            configurable: true,
            value: () => commentText,
        });
        expect(core.resolveAtPoint(document, 10, 20)).toBeNull();
    });

    it('limits Reddit to explicit post/comment targets and preserves navigation actions', () => {
        const {document, core} = page(`
            <header id="reddit-header">
                <button id="open-menu" aria-label="Open menu">Open menu</button>
                <a id="reddit-home" href="/">Go to Reddit Home</a>
                <a id="community" href="/r/MiniMax_AI">r/MiniMax_AI</a>
                <button id="open-chat">Open chat</button>
                <button id="create-post">Create</button>
                <button id="open-inbox">Open inbox</button>
                <span id="advertise">Advertise on Reddit</span>
            </header>
            <main>
                <shreddit-post id="post">
                    <h1 id="post-title-t3_fixture">M3.1 has strong potential to be the most cost-efficient large model ahead</h1>
                    <div slot="text-body">
                        <p id="post-body">I have gone through the technical specifications and want to share my analysis here.</p>
                        <ul><li id="post-list-item">The model uses sparse attention.</li></ul>
                    </div>
                    <div id="post-actions">
                        <button id="share">Share</button>
                        <button id="reply">Reply</button>
                    </div>
                </shreddit-post>
                <shreddit-comment id="comment-host">
                    <div slot="comment"><p id="comment-body">This is a useful comment.</p></div>
                    <button id="comment-reply">Reply</button>
                </shreddit-comment>
                <p id="unscoped-copy">Open profile menu</p>
            </main>
        `, 'https://www.reddit.com/r/MiniMax_AI/comments/1v73a0r/m31_has_strong_potential_to_be_the_most/');
        const title = document.querySelector('#post-title-t3_fixture')!;
        const body = document.querySelector('#post-body')!;
        const listItem = document.querySelector('#post-list-item')!;
        const comment = document.querySelector('#comment-body')!;
        const controls = ['open-menu', 'open-chat', 'create-post', 'open-inbox', 'share', 'reply', 'comment-reply']
            .map((id) => document.querySelector(`#${id}`)!);

        expect(redditAdapter.matches(new URL('https://www.reddit.com/r/MiniMax_AI/comments/1'))).toBe(true);
        expect(redditAdapter.matches(new URL('https://example.test/article'))).toBe(false);

        const candidates = core.discover(document);
        expect(candidates.find((candidate) => candidate.element === title))
            .toMatchObject({adapterId: 'reddit', reason: 'reddit-post-title'});
        expect(candidates.find((candidate) => candidate.element === body))
            .toMatchObject({adapterId: 'reddit', reason: 'reddit-post-prose'});
        expect(candidates.find((candidate) => candidate.element === listItem))
            .toMatchObject({adapterId: 'reddit', reason: 'reddit-post-prose'});
        expect(candidates.find((candidate) => candidate.element === comment))
            .toMatchObject({adapterId: 'reddit', reason: 'reddit-comment-prose'});
        expect(candidates.some((candidate) => candidate.adapterId !== 'reddit')).toBe(false);

        for (const control of controls) {
            expect(core.resolve(control.firstChild)).toBeNull();
            expect(core.shouldStayOriginal(control)).toBe(true);
            expect(core.shouldIgnoreMutation(control)).toBe(true);
        }
        expect(core.resolve(document.querySelector('#reddit-home')?.firstChild)).toBeNull();
        expect(core.resolve(document.querySelector('#community')?.firstChild)).toBeNull();
        expect(core.resolve(document.querySelector('#advertise')?.firstChild)).toBeNull();
        expect(core.resolve(document.querySelector('#unscoped-copy')?.firstChild)).toBeNull();
    });

    it.each([
        ['slot', '<div slot="comment" data-comment-body>', '</div>'],
        ['rtjson', '<div id="t1_rich-comment-rtjson-content" data-comment-body>', '</div>'],
    ])('Reddit 普通评论 %s 的完整富文本块同时支持全文发现与悬浮，保留操作和代码', (_name, open, close) => {
        const headings = Array.from({length: 6}, (_, index) =>
            `<h${index + 1} id="rich-heading-${index + 1}">Readable section heading number ${index + 1}</h${index + 1}>`).join('');
        const {document, core} = page(`<main><shreddit-comment>
            <h3 id="comment-author">Example reader with a long display name</h3>
            ${open}<p id="rich-paragraph">An ordinary paragraph keeps its reading context.</p>${headings}
                <ul><li id="rich-list">A separate list item describes another useful detail.</li></ul>
                <blockquote id="rich-quote">A quoted explanation stays independently readable.</blockquote>
                <table><thead><tr><th id="rich-table-heading">Reading method</th></tr></thead><tbody>
                    <tr><td id="rich-table-cell">Follow <a id="rich-link" href="/r/example/wiki/">this practical guide</a> and keep <code id="rich-code">KEEP_SOURCE_CODE</code>.</td></tr>
                    <tr><td id="rich-table-paragraph-cell"><p id="rich-table-paragraph">A paragraph inside a cell must be translated only once.</p></td></tr>
                </tbody></table>
                <pre id="rich-pre"><code>KEEP_BLOCK_CODE</code></pre>
                <button id="rich-button"><span>Reply to this comment</span></button>
                <div contenteditable="true"><h3 id="rich-draft">A private reply draft remains unchanged.</h3></div>
                <h3 id="rich-no-translate" translate="no">Original protected heading</h3>
            ${close}<button id="outside-button">Open comment options</button>
        </shreddit-comment><h3 id="outside-heading">Other page navigation remains original</h3>
        <div slot="comment"><h3 id="unscoped-slot">A matching slot outside a comment is not body content</h3></div>
        <shreddit-comment><div id="t1_rich-comment-rtjson-content-extra"><h3 id="near-miss-body">A near-miss content identifier remains outside the body</h3></div></shreddit-comment></main>`,
        'https://www.reddit.com/r/example/comments/123/topic/');
        const before = document.body.innerHTML;
        const protectedCode = document.getElementById('rich-code')!;
        const protectedCodeText = protectedCode.firstChild;
        const originalCodeHTML = protectedCode.outerHTML;
        const required = ['rich-paragraph', ...Array.from({length: 6}, (_, index) => `rich-heading-${index + 1}`),
            'rich-list', 'rich-quote', 'rich-table-heading', 'rich-table-cell', 'rich-table-paragraph'];
        const candidates = core.discover(document);
        expect(candidates.map(candidate => candidate.element.id).sort()).toEqual([...required].sort());
        const sourceText = candidates.map(candidate => extractTranslationTextFromNodes(
            candidate.nodes ?? [candidate.element], core.shouldStayOriginal)).join('\n');
        for (const id of required) {
            const owner = document.getElementById(id)!;
            const text = id === 'rich-table-cell' ? owner.querySelector('a')!.firstChild : owner.firstChild;
            const resolved = core.resolve(text);
            expect({id: resolved?.element.id, adapterId: resolved?.adapterId, reason: resolved?.reason}, id)
                .toEqual({id: owner.id, adapterId: 'reddit', reason: 'reddit-comment-prose'});
            expect(resolved?.element, id).toBe(owner);
            if (id === 'rich-table-paragraph') {
                const fullOwner = candidates.filter(candidate => candidate.element === owner);
                expect(fullOwner).toHaveLength(1);
                const fullSource = extractTranslationTextFromNodes(
                    fullOwner[0]!.nodes ?? [owner], core.shouldStayOriginal);
                const hoverSource = extractTranslationTextFromNodes(
                    resolved!.nodes ?? [resolved!.element], core.shouldStayOriginal);
                expect(fullSource).toBe('A paragraph inside a cell must be translated only once.');
                expect(hoverSource).toBe(fullSource);
                expect(resolved!.nodes).toBeUndefined();
            }
        }
        // 含独立段落的单元格由段落持有；外层 TD 不能再生成重复译文。
        expect(candidates.some(candidate => candidate.element.id === 'rich-table-paragraph-cell')).toBe(false);
        expect(sourceText).toContain('this practical guide');
        expect(sourceText.match(/A paragraph inside a cell must be translated only once\./g)).toHaveLength(1);
        expect(sourceText).not.toMatch(/KEEP_SOURCE_CODE|KEEP_BLOCK_CODE|Reply to|private reply|protected heading|display name|navigation|matching slot|near-miss/);
        for (const id of ['comment-author', 'rich-pre', 'rich-button', 'rich-draft', 'rich-no-translate',
            'outside-button', 'outside-heading', 'unscoped-slot', 'near-miss-body']) {
            expect(core.resolve(document.getElementById(id)!.firstChild), id).toBeNull();
        }
        const cell = document.getElementById('rich-table-cell')!;
        const link = document.getElementById('rich-link')!;
        // 命中 inline code 可解析到包围正文，但代码本身不能进入翻译槽或被改写。
        expect(core.resolve(protectedCodeText)?.element).toBe(cell);
        const snapshot = createTranslationSourceSnapshot(cell as unknown as HTMLElement, core.shouldStayOriginal);
        expect(snapshot.slots.map(slot => slot.source).join(' ')).not.toContain('KEEP_SOURCE_CODE');
        const output = applyTranslationsToSnapshot(snapshot, snapshot.slots.map(() => '已翻译的阅读内容'));
        expect(output).toContain('href="/r/example/wiki/"');
        expect(output).toContain(originalCodeHTML);
        expect(document.getElementById('rich-code')).toBe(protectedCode);
        expect(protectedCode.firstChild).toBe(protectedCodeText);
        expect(protectedCode.outerHTML).toBe(originalCodeHTML);
        expect(link.getAttribute('href')).toBe('/r/example/wiki/');
        expect(document.getElementById('rich-link')).toBe(link);
        expect(document.body.innerHTML).toBe(before);
    });

    it.each([
        ['slot', 'slot="comment"'],
        ['rtjson', 'id="t1_nested-comment-rtjson-content"'],
    ])('Reddit %s 评论表格、列表和引用中的独立段落保留全文与悬浮边界', (_name, marker) => {
        const {document, core} = page(`<main><shreddit-comment><div ${marker}>
            <table><thead><tr><th id="nested-th"><p id="head-one">A first descriptive table heading.</p><p id="head-two">A second descriptive table heading.</p></th></tr></thead>
            <tbody><tr><td id="nested-td"><p id="body-one">The first paragraph has <a id="nested-link" href="/guide">a useful link</a>.</p>
                <p id="body-two">The second paragraph keeps <code id="nested-code">PROTECTED_CODE</code> separately.</p>
                <ul><li id="nested-li"><p id="list-one">The first list paragraph is independently readable.</p><p id="list-two">The second list paragraph is independently readable.</p></li></ul>
                <blockquote id="nested-quote"><p id="quote-one">The first quoted paragraph remains readable.</p><p id="quote-two">The second quoted paragraph remains readable.</p></blockquote>
                <div contenteditable="true"><p id="nested-editor">A private draft should remain protected.</p></div>
            </td></tr><tr><td id="plain-cell">A plain cell remains an independent readable candidate.</td></tr>
            <tr><td id="single-cell"><p id="single-paragraph">A single paragraph remains an independent readable candidate.</p></td></tr></tbody></table>
        </div></shreddit-comment></main>`, 'https://www.reddit.com/r/example/comments/123/topic/');
        const original = document.body.innerHTML;
        const expected = ['head-one', 'head-two', 'body-one', 'body-two', 'list-one', 'list-two',
            'quote-one', 'quote-two', 'plain-cell', 'single-paragraph'];
        const candidates = core.discover(document);
        expect(candidates.map(candidate => candidate.element.id).sort()).toEqual([...expected].sort());
        for (const id of expected) {
            const element = document.getElementById(id)!;
            const resolved = core.resolve(element.firstChild);
            expect(resolved?.element, id).toBe(element);
            expect(candidates.filter(candidate => candidate.element === element), id).toHaveLength(1);
        }
        expect(core.resolve(document.getElementById('nested-editor')!.firstChild)).toBeNull();
        expect(extractTranslationTextFromNodes(candidates.flatMap(candidate => candidate.nodes ?? [candidate.element]),
            core.shouldStayOriginal)).not.toContain('PROTECTED_CODE');
        expect(document.getElementById('nested-link')!.getAttribute('href')).toBe('/guide');
        expect(document.body.innerHTML).toBe(original);
    });

    it.each(['slot="comment"', 'id="t1_mixed-comment-rtjson-content"'])(
        'Reddit %s 表格单元格在子块前后的正文均可被全文和悬浮独立翻译', (marker) => {
            const {document, core} = page(`<main><shreddit-comment><div ${marker}><table><tr><td id="mixed-cell">A readable introduction with <a id="mixed-link" href="/guide">an original link</a> and <code id="mixed-code">DO_NOT_SEND</code>.
                <p id="mixed-child">The first independently readable paragraph.</p>
                <p id="mixed-child-two">The second independently readable paragraph.</p>
                A readable closing explanation with <strong>important details</strong>.</td></tr></table></div></shreddit-comment></main>`,
            'https://www.reddit.com/r/example/comments/123/topic/');
            const before = document.body.innerHTML;
            const cell = document.getElementById('mixed-cell')!;
            const intro = cell.firstChild!;
            const tail = [...cell.childNodes].find(node => node.textContent?.includes('A readable closing explanation'))!;
            const candidates = core.discover(document);
            const runs = candidates.filter(candidate => candidate.element === cell && candidate.nodes);
            expect(runs).toHaveLength(2);
            const runSources = runs.map(candidate => extractTranslationTextFromNodes(candidate.nodes!, core.shouldStayOriginal));
            expect(runSources[0]).toContain('A readable introduction with');
            expect(runSources[0]).toContain('an original link');
            expect(runSources[0]).not.toContain('DO_NOT_SEND');
            expect(runSources[1]).toContain('A readable closing explanation');
            expect(runSources[1]).toContain('important details');
            expect(core.resolve(intro)?.nodes).toEqual(runs[0]!.nodes);
            expect(core.resolve(tail)?.nodes).toEqual(runs[1]!.nodes);
            for (const id of ['mixed-child', 'mixed-child-two']) {
                const child = document.getElementById(id)!;
                expect(candidates.filter(candidate => candidate.element === child)).toHaveLength(1);
                expect(core.resolve(child.firstChild)?.element).toBe(child);
            }
            expect(document.getElementById('mixed-link')!.getAttribute('href')).toBe('/guide');
            expect(document.getElementById('mixed-code')!.textContent).toBe('DO_NOT_SEND');
            expect(document.body.innerHTML).toBe(before);
        },
    );

    it.each([
        ['slot="comment"', 'td'], ['slot="comment"', 'th'],
        ['slot="comment"', 'li'], ['slot="comment"', 'blockquote'],
        ['id="t1_nested-comment-rtjson-content"', 'td'], ['id="t1_nested-comment-rtjson-content"', 'th'],
        ['id="t1_nested-comment-rtjson-content"', 'li'], ['id="t1_nested-comment-rtjson-content"', 'blockquote'],
    ])('Reddit %s 的 %s 内容同时含 DIV、段落与行内文字时不遗漏正文', (marker, tag) => {
        const opening = tag === 'td' || tag === 'th' ? '<table><tbody><tr>' : tag === 'li' ? '<ul>' : '';
        const closing = tag === 'td' || tag === 'th' ? '</tr></tbody></table>' : tag === 'li' ? '</ul>' : '';
        const {document, core} = page(`<main><shreddit-comment><div ${marker}>
            ${opening}<${tag} id="container">An opening explanation with <a id="source-link" href="/guide">a practical guide</a>.
                <div id="outer">The outer introduction provides useful background.
                    <div id="inner">The nested explanation keeps <code id="protected-code">DO_NOT_TRANSLATE</code> safe.</div>
                    <p id="inner-paragraph">A paragraph inside the outer block remains separate.</p>
                    The outer conclusion remains readable.
                    <button id="protected-button"><div>Do not translate this action.</div></button>
                    <div contenteditable="true" id="protected-editor"><p>Do not translate this draft.</p></div>
                </div>
                <p id="peer">The peer paragraph remains independently readable.</p>
                A final explanation follows the paragraph.</${tag}>${closing}
        </div><div id="outside-container"><div id="outside-body">Comment metadata should remain unchanged.</div></div></shreddit-comment>
        <div slot="comment"><div id="unscoped-body">An unrelated page section remains unchanged.</div></div></main>`,
        'https://www.reddit.com/r/example/comments/123/topic/');
        const before = document.body.innerHTML;
        const candidates = core.discover(document);
        const sources = candidates.map(candidate => extractTranslationTextFromNodes(candidate.nodes ?? [candidate.element], core.shouldStayOriginal));
        const required = [
            'An opening explanation with a practical guide .',
            'The outer introduction provides useful background.',
            'The nested explanation keeps  safe.',
            'A paragraph inside the outer block remains separate.',
            'The outer conclusion remains readable.',
            'The peer paragraph remains independently readable.',
            'A final explanation follows the paragraph.',
        ];
        expect(candidates).toHaveLength(required.length);
        for (const text of required) expect(sources.filter(source => source.replace(/\s+/gu, ' ').trim() === text.replace(/\s+/gu, ' ').trim()), text).toHaveLength(1);
        expect(sources.join(' ')).not.toMatch(/DO_NOT_TRANSLATE|Do not translate this action|Do not translate this draft/);
        for (const id of ['outer', 'inner', 'inner-paragraph', 'peer']) {
            const element = document.getElementById(id)!;
            const node = [...element.childNodes].find(child => child.nodeType === 3 && child.textContent?.trim())!;
            const hover = core.resolve(node);
            expect(hover, id).not.toBeNull();
            const hoverSource = extractTranslationTextFromNodes(hover!.nodes ?? [hover!.element], core.shouldStayOriginal).replace(/\s+/gu, ' ').trim();
            expect(required.map(text => text.replace(/\s+/gu, ' ').trim()), id).toContain(hoverSource);
            expect(sources.filter(source => source.replace(/\s+/gu, ' ').trim() === hoverSource), id).toHaveLength(1);
        }
        expect(core.resolve(document.querySelector('#protected-button div')!.firstChild)).toBeNull();
        expect(core.resolve(document.querySelector('#protected-editor p')!.firstChild)).toBeNull();
        expect(core.resolve(document.getElementById('outside-body')!.firstChild)).toBeNull();
        expect(core.resolve(document.getElementById('unscoped-body')!.firstChild)).toBeNull();
        expect(document.querySelector('#source-link')!.getAttribute('href')).toBe('/guide');
        expect(document.body.innerHTML).toBe(before);
    });

    it.each(['slot="comment"', 'id="t1_dynamic-comment-rtjson-content"'])(
        'Reddit %s 的单个 DIV 及动态替换 DIV 重新发现与悬浮一致', (marker) => {
            const {document, core} = page(`<main><shreddit-comment><div ${marker}><table><tbody><tr><td id="dynamic-container">
                <div id="initial-div">The initial independent explanation remains complete.</div>
            </td></tr></tbody></table></div></shreddit-comment></main>`, 'https://www.reddit.com/r/example/comments/123/topic/');
            const container = document.getElementById('dynamic-container')!;
            const initial = document.getElementById('initial-div')!;
            let candidates = core.discover(document);
            expect(candidates).toHaveLength(1);
            expect(candidates[0]!.element).toBe(initial);
            expect(extractTranslationTextFromNodes(candidates[0]!.nodes ?? [initial], core.shouldStayOriginal))
                .toBe('The initial independent explanation remains complete.');
            expect(core.resolve(initial.firstChild)?.element).toBe(initial);
            initial.remove();
            container.insertAdjacentHTML('beforeend', '<div id="replacement-div">The replacement independent explanation remains complete.</div>'
                + '<p id="replacement-paragraph">The additional paragraph remains separate.</p>');
            const replacement = document.getElementById('replacement-div')!;
            const paragraph = document.getElementById('replacement-paragraph')!;
            candidates = core.discover(document);
            expect(candidates.map(candidate => candidate.element.id).sort()).toEqual(['replacement-div', 'replacement-paragraph']);
            expect(core.resolve(initial.firstChild)).toBeNull();
            expect(core.resolve(replacement.firstChild)?.element).toBe(replacement);
            expect(core.resolve(paragraph.firstChild)?.element).toBe(paragraph);
            replacement.remove();
            expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['replacement-paragraph']);
            expect(core.resolve(replacement.firstChild)).toBeNull();
        },
    );

    it('Reddit 普通评论富文本在正文标记变化和动态新增后重新验证候选', () => {
        const {document, core} = page('<main><shreddit-comment><div id="t1_dynamic-comment-rtjson-content">'
            + '<h3 id="dynamic-heading">A dynamically loaded section remains readable.</h3></div></shreddit-comment></main>',
        'https://www.reddit.com/r/example/comments/123/topic/');
        const body = document.getElementById('t1_dynamic-comment-rtjson-content')!;
        const heading = document.getElementById('dynamic-heading')!;
        expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['dynamic-heading']);
        expect(core.resolve(heading.firstChild)?.element).toBe(heading);
        body.removeAttribute('id');
        expect(core.discover(document)).toEqual([]);
        expect(core.resolve(heading.firstChild)).toBeNull();
        body.setAttribute('slot', 'comment');
        body.insertAdjacentHTML('beforeend', '<table><tr><td id="dynamic-cell">Another readable comparison loaded later.</td></tr></table>');
        const cell = document.getElementById('dynamic-cell')!;
        expect(core.discover(body).map(candidate => candidate.element.id)).toEqual(['dynamic-heading', 'dynamic-cell']);
        expect(core.resolve(cell.firstChild)?.element).toBe(cell);
        body.remove();
        expect(core.discover(document)).toEqual([]);
    });

    it.each(['/search/?q=language&type=posts', '/r/languagelearning/search/?q=reading&type=comments'])(
        'Reddit 搜索 %s 在 focus 范围发现 SDUI 标题和评论，保护元数据与操作', (pathname) => {
            const fixture = readFileSync(new URL('./fixtures/translation-pages/reddit-search.html', import.meta.url), 'utf8');
            const {document} = parseHTML(fixture);
            const core = createTranslationCore({url: new URL(pathname, 'https://www.reddit.com')});
            const expected = ['search-title', 'search-comment', 'comment-first', 'comment-second', 'comment-list'];
            const before = document.body.innerHTML;
            const candidates = core.discover(document);
            expect(candidates.map(candidate => candidate.element.id)).toEqual(expected);
            for (const id of expected) {
                const owner = document.getElementById(id)!;
                expect(core.resolve(owner.firstChild)).toMatchObject({element: owner, adapterId: 'reddit'});
            }
            expect(core.resolve(document.querySelector('#search-title mark')!.firstChild)?.element.id).toBe('search-title');
            expect(core.resolve(document.querySelector('#search-comment mark')!.firstChild)?.element.id).toBe('search-comment');
            for (const selector of ['nav a', 'button', 'input', '#post-metadata a', '#author', 'faceplate-timeago',
                '#search-heading', '#result-label', '#sidebar p']) {
                for (const element of document.querySelectorAll(selector)) {
                    expect(core.resolve(element.firstChild ?? element), selector).toBeNull();
                }
            }
            const sources = candidates.map(candidate => extractTranslationText(candidate.element, core.shouldStayOriginal));
            expect(sources.join('\n')).not.toMatch(/KEEP_ORIGINAL_CODE|Upvote|Share|Reply|Show more|u\/example|r\/languagelearning|hours ago/);
            expect(document.body.innerHTML).toBe(before);

            const late = document.createElement('article');
            late.setAttribute('data-testid', 'sdui-post-unit');
            late.innerHTML = '<a href="/r/example/comments/late/"><span id="late-title" data-testid="post-title-text">A newly loaded search result about daily reading</span></a><button>Share</button>';
            document.querySelector('main')!.append(late);
            expect(core.discover(late).map(candidate => candidate.element.id)).toEqual(['late-title']);
            const title = late.querySelector('#late-title')!;
            title.removeAttribute('data-testid');
            expect(core.resolve(title.firstChild)).toBeNull();
            title.setAttribute('data-testid', 'post-title-text');
            expect(core.resolve(title.firstChild)?.element).toBe(title);
            late.remove();
            expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(expected);
        },
    );

    it.each(['/user/example/', '/user/example/comments/', '/u/example/'])(
        'Reddit 用户主页 %s 发现父帖标题、分块评论与裸正文，保留普通帖子边界', (pathname) => {
            const fixture = readFileSync(new URL('./fixtures/translation-pages/reddit-profile.html', import.meta.url), 'utf8');
            const {document} = parseHTML(fixture);
            const core = createTranslationCore({url: new URL(pathname, 'https://www.reddit.com')});
            const expected = ['profile-title', 'profile-comment', 'profile-title-second', 'profile-comment-second',
                'profile-comment-third', 'profile-comment-list', 'profile-comment-quote', 'profile-comment-heading',
                'profile-title-bare', 't1_bare-post-rtjson-content', 'ordinary-title', 'ordinary-body', 'ordinary-comment'];
            const before = document.body.innerHTML;
            const candidates = core.discover(document);
            expect(candidates.map(candidate => candidate.element.id)).toEqual(expected);
            for (const id of expected) {
                const owner = document.getElementById(id)!;
                expect(core.resolve(owner.firstChild)).toMatchObject({element: owner, adapterId: 'reddit'});
            }
            for (const [selector, id] of [
                ['#profile-title-emphasis', 'profile-title'], ['#profile-source-link', 'profile-comment-second'],
                ['#profile-comment-emphasis', 'profile-comment-third'], ['#profile-bare-emphasis', 't1_bare-post-rtjson-content'],
                ['#profile-bare-link', 't1_bare-post-rtjson-content'],
            ]) {
                expect(core.resolve(document.querySelector(selector!)!.firstChild)?.element.id, selector).toBe(id);
            }
            for (const selector of ['#profile-navigation a', 'button', '.metadata a', 'faceplate-timeago',
                '#profile-heading', '#profile-sidebar h2', '#profile-sidebar p']) {
                for (const element of document.querySelectorAll(selector)) {
                    expect(core.resolve(element.firstChild ?? element), selector).toBeNull();
                }
            }
            const sources = candidates.map(candidate => extractTranslationTextFromNodes(
                candidate.nodes ?? [candidate.element], core.shouldStayOriginal));
            expect(sources.join('\n')).not.toMatch(/KEEP_ORIGINAL_CODE|Reddit Home|Share|Reply|Show more|u\/example|r\/languagelearning|hours ago|About this user/);
            expect(sources.filter(source => source.includes('Compare the original meaning'))).toHaveLength(1);
            expect(sources.filter(source => source.includes('Start with familiar topics'))).toHaveLength(1);
            expect(document.body.innerHTML).toBe(before);
        },
    );

    it('Reddit 用户主页动态评论拆分直接文本与嵌套段落，替换和移除后不复用旧候选', () => {
        const {document, core} = page('<main></main>', 'https://www.reddit.com/user/example/comments/');
        const card = document.createElement('shreddit-profile-comment');
        card.innerHTML = '<h2 class="inline-block m-0"><a class="rpl" id="late-profile-title" href="/r/example/comments/late/">A recently loaded parent discussion</a></h2>'
            + '<div class="md" id="t1_late-post-rtjson-content"><span id="late-profile-intro">A direct introduction before the paragraph.</span>'
            + '<p id="late-profile-paragraph">A nested paragraph remains an independent translation.</p>'
            + '<span id="late-profile-after">A direct conclusion after the paragraph.</span></div><button>Reply</button>';
        document.querySelector('main')!.append(card);
        const sources = core.discover(card).map(candidate => extractTranslationTextFromNodes(
            candidate.nodes ?? [candidate.element], core.shouldStayOriginal));
        expect(sources).toHaveLength(4);
        expect(sources).toEqual(expect.arrayContaining(['A recently loaded parent discussion', 'A direct introduction before the paragraph.',
            'A nested paragraph remains an independent translation.', 'A direct conclusion after the paragraph.']));
        expect(core.resolve(card.querySelector('#late-profile-intro')!.firstChild)?.nodes?.length).toBeGreaterThan(0);
        expect(core.resolve(card.querySelector('#late-profile-paragraph')!.firstChild)?.element.id).toBe('late-profile-paragraph');
        expect(core.resolve(card.querySelector('#late-profile-after')!.firstChild)?.nodes?.length).toBeGreaterThan(0);
        const body = card.querySelector('[id$="-post-rtjson-content"]')!;
        body.removeAttribute('id');
        expect(core.resolve(body.querySelector('p')!.firstChild)).toBeNull();
        body.setAttribute('id', '-post-rtjson-content');
        body.innerHTML = '<p id="replacement-profile-comment">The host replaced the previous comment body.</p>';
        expect(core.discover(card).map(candidate => candidate.element.id)).toEqual(['late-profile-title', 'replacement-profile-comment']);
        card.remove();
        expect(core.discover(document)).toEqual([]);
    });

    it.each(['content', 'all'] as const)('Reddit %s 范围不叠加外部译文，也不吞掉未翻译的相邻正文', (scope) => {
        const {document} = page(`<main><shreddit-post>
            <h1 slot="title" id="translated-title">A model with strong potential
                <font class="notranslate immersive-translate-target-wrapper"><br><font>已有标题译文</font></font>
            </h1><div slot="text-body">
                <p id="translated-prose">Original model analysis <strong id="emphasis">with useful detail</strong>
                    <font class="notranslate immersive-translate-target-wrapper"><br><font>已有正文译文</font></font>
                </p><p id="remaining">This paragraph still needs translation.</p>
            </div></shreddit-post></main>`);
        const core = createTranslationCore({scope, url: new URL('https://www.reddit.com/r/example/comments/example')});
        const title = document.querySelector<HTMLElement>('#translated-title')!;
        const prose = document.querySelector<HTMLElement>('#translated-prose')!;
        const before = document.body.innerHTML;
        expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['remaining']);
        for (const node of [title, title.firstChild, prose, prose.firstChild, document.querySelector('#emphasis'), prose.querySelector('font')]) {
            expect(core.resolve(node)).toBeNull();
        }
        expect(extractTranslationText(prose)).toBe('');
        expect(collectLiveTranslationTextSlots(prose)).toEqual([]);
        const snapshot = createTranslationSourceSnapshot(document.querySelector('main')!);
        expect(snapshot.slots.map(slot => slot.source)).toEqual(['This paragraph still needs translation.']);
        const output = applyTranslationsToSnapshot(snapshot, ['剩余正文译文']);
        expect(output).toContain('剩余正文译文');
        expect(output).not.toMatch(/已有|Original model|A model|immersive-translate/);
        expect(createTranslationSourceSnapshot(prose).clone.innerHTML).toBe('');
        expect(document.body.innerHTML).toBe(before);
        prose.querySelector('.immersive-translate-target-wrapper')!.remove();
        expect(core.discover(prose).map(candidate => candidate.element)).toContain(prose);
    });

    it('只识别明确的外部译文 wrapper，普通 notranslate 术语与代码仍保留在译文骨架中', () => {
        const {document, core} = page('<p id="prose">Use <span class="notranslate">MiniMax</span> with <code>api_key</code>.</p>');
        const prose = document.querySelector<HTMLElement>('p')!;
        expect(core.discover(document).map(candidate => candidate.element)).toEqual([prose]);
        const snapshot = createTranslationSourceSnapshot(prose);
        expect(snapshot.clone.innerHTML).toContain('MiniMax');
        expect(snapshot.clone.innerHTML).toContain('<code>api_key</code>');
    });

    it('快照不会把外部译文复制成丢失标记的第二份文字', () => {
        const {document} = page('<p id="source">Original sentence.<font class="notranslate immersive-translate-target-wrapper"><br><font>已有译文</font></font></p>');
        const paragraph = document.querySelector<HTMLElement>('p')!;
        const original = paragraph.innerHTML;
        const snapshot = createTranslationSourceSnapshot(paragraph);
        expect(applyTranslationsToSnapshot(snapshot, ['新的译文'])).toBe('');
        expect(paragraph.innerHTML).toBe(original);
    });

    it('外部译文只保护局部单元，body 直属产物不关闭页面，开放 Shadow DOM 继承相同边界', () => {
        const {document, core} = page('<font class="immersive-translate-target-wrapper">页面译文</font><p id="remaining">Remaining source paragraph.</p><comment-body></comment-body>');
        const shadow = document.querySelector('comment-body')!.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p id="translated">Source comment.<font class="immersive-translate-target-wrapper">已有评论译文</font></p><p id="new-comment">A new comment.</p>';
        expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['remaining', 'new-comment']);
        expect(core.resolve(shadow.querySelector('#translated')!.firstChild)).toBeNull();
        expect(extractTranslationText(shadow.querySelector('#translated')!)).toBe('');
    });

    it('bounds cyclic Shadow DOM coordinate lookup without overflowing the call stack', () => {
        const {document, core} = page('<main><article-card id="host"></article-card></main>');
        const host = document.querySelector('#host')!;
        const shadowRoot = host.attachShadow({mode: 'open'});

        Object.defineProperty(document, 'elementFromPoint', {
            configurable: true,
            value: () => host,
        });
        Object.defineProperty(shadowRoot, 'elementFromPoint', {
            configurable: true,
            value: () => host,
        });

        expect(() => core.resolveAtPoint(document, 10, 20)).not.toThrow();
        expect(core.resolveAtPoint(document, 10, 20)).toBeNull();
    });

    it.each(['content', 'all'] as const)('protects GitHub repository breadcrumb and author identities in %s scope', scope => {
        // Public /Niko1221/Strata/pulls DOM observed on 2026-11-13; hashed classes are deliberately omitted.
        const {document} = page(`
            <header><nav data-component="Breadcrumbs" aria-label="Breadcrumbs"><ol>
                <li><a id="owner" data-component="Breadcrumbs.Item" href="/Niko1221"><span>Niko1221</span></a></li>
                <li><a id="repository" data-component="Breadcrumbs.Item" href="/Niko1221/Strata"><span>Strata</span></a></li>
            </ol></nav><nav><a id="code" href="/Niko1221/Strata">Code</a><a id="pulls" href="/Niko1221/Strata/pulls">Pull requests</a></nav></header>
            <main><h3><a id="title" data-testid="listitem-title-link" href="/Niko1221/Strata/pull/1">Improve the translation of repository discussions</a></h3>
                <ul data-listview-component="items-list"><li id="identities"><a id="pr-author" data-testid="author-filter-link" href="/Niko1221/Strata/pulls?author=FixtureAuthor"><span>Fixture Author</span></a>
                    <a id="profile-user" data-hovercard-type="user" href="/FixtureUser">Fixture User</a>
                    <a id="profile-org" data-hovercard-type="organization" href="/FixtureOrg">Fixture Organization</a>
                    <a id="profile-repo" data-hovercard-type="repository" href="/FixtureOrg/FixtureRepo">Fixture Repository</a>
                    <a id="missing-href" data-hovercard-type="user">A readable example without a user destination</a></li></ul>
                <article class="markdown-body"><p id="prose">A readable explanation links to <a id="reading-link" href="/Niko1221">the project author</a>.</p>
                <p><a id="body-profile" data-hovercard-type="user" href="/Niko1221">An ordinary reading link inside the discussion</a></p>
                <header><nav data-component="Breadcrumbs"><a id="example" data-component="Breadcrumbs.Item" href="/example">A breadcrumb example inside a discussion remains readable</a></nav></header></article>
            </main>
        `, 'https://github.com/Niko1221/Strata/pulls');
        const core = createTranslationCore({url: new URL('https://github.com/Niko1221/Strata/pulls'), scope});
        const before = new TranslationCandidateCore({url: core.url, scope,
            adapters: core.adapters.filter(adapter => adapter.id !== 'github-repository-identity')});
        expect(before.shouldStayOriginal(document.getElementById('owner')!)).toBe(false);
        const header = document.querySelector<HTMLElement>('header')!;
        const original = header.outerHTML;
        const checkIdentity = (id: string) => {
            const element = document.getElementById(id)!;
            for (const target of [element, ...element.querySelectorAll('*')]) {
                expect(core.shouldStayOriginal(target), id).toBe(true);
                expect(core.shouldOmitFromTranslation(target), id).toBe(true);
                expect(core.shouldIgnoreMutation(target), id).toBe(true);
                expect(core.resolve(target.firstChild), id).toBeNull();
            }
            expect(core.discover(element), id).toEqual([]);
        };
        checkIdentity('owner');
        checkIdentity('repository');
        checkIdentity('pr-author');
        const identities = document.querySelector<HTMLElement>('#identities')!;
        const identitySnapshot = createTranslationSourceSnapshot(identities, core.shouldStayOriginal, undefined, undefined, core.shouldOmitFromTranslation);
        expect(identitySnapshot.slots.map(slot => slot.source).join(' ')).not.toContain('Fixture Author');
        for (const id of ['code', 'pulls', 'reading-link', 'profile-user', 'profile-org', 'profile-repo', 'body-profile', 'missing-href', 'example']) {
            expect(core.shouldStayOriginal(document.getElementById(id)!), id).toBe(false);
        }
        for (const id of ['title', 'prose']) {
            const element = document.getElementById(id)!;
            expect(core.discover(document).some(candidate => candidate.element.contains(element)), id).toBe(true);
            expect(core.resolve(element.firstChild)?.element.contains(element), id).toBe(true);
        }
        for (let pass = 0; pass < 2; pass += 1) {
            const snapshot = createTranslationSourceSnapshot(header, core.shouldStayOriginal, undefined, undefined, core.shouldOmitFromTranslation);
            const source = snapshot.slots.map(slot => slot.source).join(' ');
            expect(source).not.toContain('Niko1221');
            expect(source).not.toContain('Strata');
            applyTranslationsToSnapshot(snapshot, snapshot.slots.map(() => '导航译文'));
            expect(header.outerHTML).toBe(original);
        }
        header.querySelector('ol')!.insertAdjacentHTML('beforeend', '<li><a id="new-owner" data-component="Breadcrumbs.Item" href="/NewOwner"><span>New Owner</span></a></li>');
        checkIdentity('new-owner');
        document.querySelector('#repository span')!.textContent = 'AnotherRepository';
        checkIdentity('repository');
        expect(document.getElementById('repository')!.getAttribute('href')).toBe('/Niko1221/Strata');
        const elsewhere = createTranslationCore({url: new URL('https://example.com/article'), scope});
        expect(elsewhere.shouldStayOriginal(document.getElementById('owner')!)).toBe(false);
    });

    it('translates GitHub PR titles instead of pruning repository-content', () => {
        const {document, core} = page(`
            <main id="repo-content-pjax-container" class="repository-content">
                <div role="group" aria-label="Issues">
                    <a id="pr-title" class="markdown-title" data-hovercard-type="pull_request">
                        Fix quick search during full page translation
                    </a>
                </div>
            </main>
        `, 'https://github.com/FluentRead/FluentRead/pulls');
        const title = document.querySelector('#pr-title')!;
        const candidate = core.discover(document).find((item) => item.element === title);

        expect(candidate).toMatchObject({adapterId: 'github', reason: 'github-markdown-title'});
        expect(core.resolve(title)?.element).toBe(title);
    });

    it.each([
        ['legacy', 'ReposListItem-module__TopicsList__fixture', 'ReposListItem-module__LabelsContainer__fixture', ''],
        ['current-small', 'TopicsList__XBoKUv SmallScreenOnly__KktHod', 'LabelsContainer__Bi_rOW', 'data-listview-component="items-list"'],
        ['current-large', 'TopicsList__XBoKUv HideOnSmallScreen__zMyWHa', 'LabelsContainer__Bi_rOW', 'data-listview-component="items-list"'],
    ])('保护 GitHub %s 仓库列表的任意技术标签和受控元数据，正文相同词仍可翻译', (_variant, topicsClass, metadataClass, listAttributes) => {
        const {document, core} = page(`
            <main><ul ${listAttributes}><li id="repository">
                <div data-listview-item-title-container="true"><h3><a href="/example/compiler">Compiler</a></h3>
                    <span id="visibility" data-listview-item-visibility-label="true">Public</span></div>
                <div id="description" class="repos-list-description">Java and Python support the new QuasarLang2027 compiler. Public APIs remain useful.</div>
                <div id="topics" class="${topicsClass}">
                    <a href="/search?q=topic%3Ajava"><span>Java</span></a>
                    <a href="/search?q=topic%3Apython"><span>Python</span></a>
                    <a href="/topics/quasarlang2027"><span>QuasarLang2027</span></a>
                </div>
                <div id="metadata" class="${metadataClass}">
                    <div class="ReposListItem-module__LanguageLabelContainer__fixture"><span class="ReposListItem-module__PrimaryLanguageName__fixture">Go</span></div>
                    <span>Apache License 2.0</span><a href="/example/compiler/forks">14k forks</a>
                </div>
            </li></ul>
            <article class="markdown-body"><p id="prose">Learn <a href="/topics/java">Java</a> and <a href="/topics/python">Python</a> through public examples.</p></article>
            <div id="generic-topic-class" class="TopicsList">Java and Python are discussed here.</div>
            <section><div class="TopicsList__XBoKUv"><p id="outside-topic-prose">Technical topics remain readable outside the repository list.</p></div>
                <div class="LabelsContainer__Bi_rOW"><p id="outside-label-prose">Labels are explained in ordinary prose outside the repository list.</p></div></section>
            </main>
        `, 'https://github.com/orgs/example/repositories');
        const protectedRegions = ['visibility', 'topics', 'metadata'].map((id) => document.getElementById(id)!);
        const originals = protectedRegions.map((region) => region.outerHTML);
        const originalNodes = protectedRegions.map((region) => [...region.childNodes]);
        const candidates = core.discover(document);
        const snapshot = createTranslationSourceSnapshot(document.getElementById('repository')!,
            core.shouldStayOriginal, undefined, undefined, core.shouldOmitFromTranslation);
        expect(snapshot.slots.map(({source}) => source))
            .toEqual(['Compiler', 'Java and Python support the new QuasarLang2027 compiler. Public APIs remain useful.']);
        for (const region of protectedRegions) {
            expect(candidates.some(({element}) => element === region || region.contains(element))).toBe(false);
            expect(core.shouldStayOriginal(region)).toBe(true);
            expect(core.shouldIgnoreMutation(region)).toBe(true);
            expect(core.resolve(region.querySelector('span')?.firstChild ?? region.firstChild)).toBeNull();
            expect(createTranslationSourceSnapshot(region, core.shouldStayOriginal).slots).toEqual([]);
        }
        const description = document.getElementById('description')!;
        expect(candidates.find(({element}) => element === description))
            .toMatchObject({adapterId: 'github', reason: 'github-repository-description'});
        const prose = document.getElementById('prose')!;
        expect(core.resolve(prose.querySelector('a')!.firstChild)?.element).toBe(prose);
        expect(createTranslationSourceSnapshot(prose, core.shouldStayOriginal).slots.map(({source}) => source))
            .toEqual(['Learn', 'Java', 'and', 'Python', 'through public examples.']);
        expect(candidates.some(({element}) => element.id === 'generic-topic-class')).toBe(true);
        for (const id of ['outside-topic-prose', 'outside-label-prose']) {
            const prose = document.getElementById(id)!;
            expect(core.shouldStayOriginal(prose)).toBe(false);
            expect(core.shouldIgnoreMutation(prose)).toBe(false);
            expect(candidates.some(({element}) => element === prose)).toBe(true);
        }
        const translatedHTML = applyTranslationsToSnapshot(snapshot, snapshot.slots.map(() => '正文译文'));
        for (const region of protectedRegions) {
            expect(snapshot.clone.querySelector(`#${region.id}`)).toBeNull();
            expect(translatedHTML).not.toContain(`id="${region.id}"`);
        }
        expect(translatedHTML).toContain('正文译文');
        expect(protectedRegions.map((region) => region.outerHTML)).toEqual(originals);
        expect(protectedRegions.map((region) => [...region.childNodes])).toEqual(originalNodes);
        document.getElementById('topics')!.insertAdjacentHTML('beforeend', '<a href="/topics/future-runtime"><span>Future Runtime</span></a>');
        expect(core.discover(document.getElementById('topics')!)).toEqual([]);
        expect(createTranslationSourceSnapshot(document.getElementById('topics')!, core.shouldStayOriginal).slots).toEqual([]);
    });

    it('recognizes the new GitHub PR list title and protects author, dates and checks from both entry points', () => {
        const {document, core} = page(`
            <main><li>
                <div data-listview-item-title-container="true"><h3>
                    <a id="title" data-testid="listitem-title-link" href="/FluentRead/FluentRead/pull/243">
                        <span>fix: translate hovered visual text blocks</span>
                    </a>
                </h3><span class="Title-module__trailingBadgesSpacer__fixture"></span></div>
                <div id="metadata" class="Description-module__container__fixture PullsListItem-module__description__fixture">
                    <span>#243</span><span data-testid="timestamp-container">·
                        <a id="author" data-testid="author-filter-link">jeanchristophe13v</a> opened
                        <relative-time>last month</relative-time> · Updated last month
                    </span><button id="checks" data-testid="checks-status-badge-button">1/1</button>
                </div>
            </li><article class="markdown-body"><p id="prose">The author updated the status checks.</p></article></main>
        `, 'https://github.com/FluentRead/FluentRead/pulls');
        const title = document.getElementById('title')!;
        const metadata = document.getElementById('metadata')!;
        const before = metadata.outerHTML;
        expect(core.discover(document).map(({element}) => element.id)).toEqual(['title', 'prose']);
        expect(core.resolve(title.querySelector('span')!.firstChild))
            .toMatchObject({element: title, adapterId: 'github', reason: 'github-issue-or-pr-title'});
        for (const element of [metadata, ...metadata.querySelectorAll('*')]) {
            expect(core.resolve(element.firstChild)).toBeNull();
            expect(core.shouldStayOriginal(element)).toBe(true);
            expect(core.shouldIgnoreMutation(element)).toBe(true);
        }
        metadata.querySelector('relative-time')!.textContent = '2 months ago';
        expect(core.discover(metadata)).toEqual([]);
        expect(metadata.outerHTML).toBe(before.replace('last month</relative-time>', '2 months ago</relative-time>'));
    });

    it('protects the native GitHub PR-list heading while retaining PR and Markdown titles and non-list pages', () => {
        const {document, core} = page(`<main><react-app><div data-target="react-app.reactRoot"><meta name="react-app-name" content="pull-requests">
            <header data-component="PageLayout.Header"><h1 id="list-heading" data-testid="header-title">All pull requests</h1></header>
            <a id="pr-title" data-testid="listitem-title-link" href="/owner/repo/pull/1">Fix the translated paragraph layout</a>
            <article class="markdown-body"><header data-component="PageLayout.Header"><h1 id="readme-title" data-testid="header-title">An article heading</h1></header><p id="body">A complete source paragraph.</p></article>
            </div></react-app></main>`, 'https://github.com/owner/repo/pulls');
        const heading = document.getElementById('list-heading')!, before = heading.outerHTML;
        expect(core.shouldStayOriginal(heading)).toBe(true); expect(core.shouldIgnoreMutation(heading)).toBe(true);
        expect(core.resolve(heading.firstChild)).toBeNull();
        expect(core.discover(document).map(item => item.element.id)).toEqual(['pr-title', 'readme-title', 'body']);
        expect(createTranslationSourceSnapshot(document.querySelector('main')!, core.shouldStayOriginal).slots.map(slot => slot.source).join(' ')).not.toContain('All pull requests');
        expect(heading.outerHTML).toBe(before);
        document.querySelector('meta')!.setAttribute('content', 'pull-request');
        expect(core.shouldStayOriginal(heading)).toBe(false); expect(core.shouldIgnoreMutation(heading)).toBe(false);
        expect(core.resolve(heading.firstChild)?.element).toBe(heading);
    });

    it('protects current GitHub PR list author and timestamp metadata without hiding nearby prose', () => {
        const {document, core} = page(`
            <main>
                <ul data-listview-component="items-list">
                    <li id="row"><div data-listview-item-title-container="true"><h3>
                        <a id="current-title" data-testid="listitem-title-link" href="/FluentRead/FluentRead/pull/100"><span id="inside-title" data-testid="timestamp-container">A descriptive pull request title</span></a>
                    </h3></div><div class="container__W45oI6 description__mZjLFE">
                        <span id="metadata" data-testid="timestamp-container"><span aria-hidden="true">·</span>
                            <a id="current-author" data-testid="author-filter-link" href="/FluentRead/FluentRead/pulls?author=ExampleUser">ExampleUser</a>
                            <span> opened </span><relative-time id="current-time" datetime="2026-10-27T00:30:26Z">Oct 27, 2026</relative-time>
                        </span><span id="association" data-testid="comment-author-association">Member</span>
                    </div></li>
                    <li><span id="timestamp-includes-title" data-testid="timestamp-container"><a id="wrapped-title" data-testid="listitem-title-link" href="/owner/repo/pull/4">A readable nested title</a></span></li>
                    <li id="no-title"><span id="near-no-title" data-testid="timestamp-container"><a data-testid="author-filter-link">Readable author note</a><relative-time>yesterday</relative-time></span></li>
                    <li><a data-testid="listitem-title-link" href="/owner/repo/pull/1">Another descriptive title</a><span id="near-no-author" data-testid="timestamp-container">Readable explanation<relative-time>yesterday</relative-time></span></li>
                    <li><a data-testid="listitem-title-link" href="/owner/repo/pull/2">A third descriptive title</a><span id="temporarily-no-time" data-testid="timestamp-container"><a data-testid="author-filter-link">A readable author paragraph</a></span></li>
                </ul>
                <p id="ordinary" data-testid="timestamp-container">Ordinary prose remains readable and independently translatable.</p>
                <article class="markdown-body"><ul data-listview-component="items-list"><li><a data-testid="listitem-title-link" href="/owner/repo/pull/3">A fourth descriptive title</a><span id="markdown-near" data-testid="timestamp-container"><a data-testid="author-filter-link">Readable markdown mention</a><relative-time>yesterday</relative-time></span></li></ul></article>
            </main>
        `, 'https://github.com/FluentRead/FluentRead/pulls');
        const title = document.querySelector<HTMLElement>('#current-title')!;
        const row = document.querySelector<HTMLElement>('#row')!;
        const metadata = document.querySelector<HTMLElement>('#metadata')!;
        const author = document.querySelector<HTMLElement>('#current-author')!;
        const time = document.querySelector<HTMLElement>('#current-time')!;
        const association = document.querySelector<HTMLElement>('#association')!;
        const originalHTML = metadata.outerHTML, originalNodes = [...metadata.childNodes], originalHref = author.getAttribute('href');
        const candidates = core.discover(document);
        expect(candidates.some(({element}) => element === title)).toBe(true);
        expect(core.resolve(title.querySelector('span')!.firstChild)).toMatchObject({element: title, adapterId: 'github'});
        expect(candidates.some(({element}) => element.id === 'ordinary')).toBe(true);
        const wrappedTitle = document.getElementById('wrapped-title')!;
        expect(candidates.some(({element}) => element === wrappedTitle)).toBe(true);
        expect(core.resolve(wrappedTitle.firstChild)).toMatchObject({element: wrappedTitle, adapterId: 'github'});
        expect(core.shouldStayOriginal(association)).toBe(false);
        for (const element of [metadata, ...metadata.querySelectorAll('*')]) {
            expect(core.shouldStayOriginal(element)).toBe(true);
            expect(core.shouldOmitFromTranslation(element)).toBe(true);
            expect(core.shouldIgnoreMutation(element)).toBe(true);
            expect(core.resolve(element.firstChild)).toBeNull();
        }
        expect(candidates.some(({element}) => element === metadata || metadata.contains(element))).toBe(false);
        expect(createTranslationSourceSnapshot(row, core.shouldStayOriginal).slots.map(({source}) => source).join(' ')).not.toContain('ExampleUser');
        for (const id of ['near-no-title', 'ordinary', 'markdown-near', 'inside-title', 'timestamp-includes-title']) {
            const near = document.getElementById(id)!;
            expect(core.shouldStayOriginal(near), id).toBe(false);
            expect(core.shouldOmitFromTranslation(near), id).toBe(false);
        }
        const temporarilyNoAuthor = document.getElementById('near-no-author')!;
        expect(core.shouldStayOriginal(temporarilyNoAuthor)).toBe(true);
        expect(core.shouldIgnoreMutation(temporarilyNoAuthor)).toBe(true);
        expect(core.discover(temporarilyNoAuthor)).toEqual([]);
        const followingAuthor = author.nextSibling;
        author.remove();
        expect(core.shouldStayOriginal(metadata)).toBe(true);
        expect(core.shouldIgnoreMutation(metadata)).toBe(true);
        expect(core.discover(metadata)).toEqual([]);
        metadata.insertBefore(author, followingAuthor);
        const temporarilyNoTime = document.getElementById('temporarily-no-time')!;
        expect(core.shouldStayOriginal(temporarilyNoTime)).toBe(true);
        expect(core.shouldIgnoreMutation(temporarilyNoTime)).toBe(true);
        expect(core.discover(temporarilyNoTime)).toEqual([]);
        const followingTime = time.nextSibling;
        time.remove();
        expect(core.shouldStayOriginal(metadata)).toBe(true);
        expect(core.shouldIgnoreMutation(metadata)).toBe(true);
        expect(core.discover(metadata)).toEqual([]);
        metadata.insertBefore(time, followingTime);
        time.textContent = 'Oct 28, 2026';
        author.textContent = 'AnotherUser';
        expect(core.discover(metadata)).toEqual([]);
        expect(core.shouldIgnoreMutation(time)).toBe(true);
        expect(author.getAttribute('href')).toBe(originalHref);
        expect([...metadata.childNodes]).toEqual(originalNodes);
        expect(metadata.outerHTML).toBe(originalHTML.replace('ExampleUser</a>', 'AnotherUser</a>').replace('Oct 27, 2026</relative-time>', 'Oct 28, 2026</relative-time>'));
        const clone = metadata.cloneNode(true) as HTMLElement;
        clone.id = 'dynamic-metadata';
        row.append(clone);
        expect(core.shouldStayOriginal(clone)).toBe(true);
        expect(core.shouldIgnoreMutation(clone)).toBe(true);
        expect(core.discover(clone)).toEqual([]);
    });

    it('keeps GitHub issue-list labels and metadata original while translating titles', () => {
        const {document, core} = page(`
            <main>
                <div class="IssueRow-module__row__fixture">
                    <li id="issue-row" role="listitem">
                        <div data-listview-item-title-container="true">
                            <h3>
                                <a id="issue-title" data-testid="issue-pr-title-link" href="/Eugeny/tabby/issues/10084">
                                    right click not working
                                </a>
                            </h3>
                            <span>
                                <div data-listview-component="trailing-badge">
                                    <a href="/Eugeny/tabby/issues?q=label%3A%22T%3A%20Bug%22">
                                        <span class="prc-Token-TokenBase-te5-F prc-Token-IssueLabel-2IazM">
                                            <span>T: Bug</span>
                                        </span>
                                    </a>
                                </div>
                            </span>
                        </div>
                        <div data-testid="list-row-repo-name-and-number">
                            <span>#10084 <span class="sr-only">In Eugeny/tabby;</span></span>
                        </div>
                        <div data-testid="created-at">
                            <span>· </span>
                            <a href="/kikyoulg">kikyoulg</a>
                            <span> opened </span>
                            <relative-time>on Dec 6, 2024</relative-time>
                        </div>
                    </li>
                </div>
            </main>
        `, 'https://github.com/Eugeny/tabby/issues?q=is%3Aissue%20state%3Aopen%20macos27');
        const title = document.querySelector('#issue-title')!;
        const label = document.querySelector('.prc-Token-IssueLabel-2IazM')!;
        const repoMetadata = document.querySelector('[data-testid="list-row-repo-name-and-number"]')!;
        const createdAt = document.querySelector('[data-testid="created-at"]')!;
        const candidates = core.discover(document);

        expect(candidates.find((candidate) => candidate.element === title))
            .toMatchObject({adapterId: 'github', reason: 'github-issue-or-pr-title'});
        expect(core.resolve(label.querySelector('span')?.firstChild)).toBeNull();
        expect(core.resolve(repoMetadata.querySelector('span')?.firstChild)).toBeNull();
        expect(core.resolve(createdAt.querySelector('a')?.firstChild)).toBeNull();
        expect(core.shouldStayOriginal(label)).toBe(true);
        expect(core.shouldStayOriginal(repoMetadata)).toBe(true);
        expect(core.shouldStayOriginal(createdAt)).toBe(true);
        expect(core.shouldIgnoreMutation(label)).toBe(true);
        expect(core.shouldIgnoreMutation(repoMetadata)).toBe(true);
        expect(core.shouldIgnoreMutation(createdAt)).toBe(true);
    });

    it.each([
        ['10084', 'kikyoulg', 'on Dec 6, 2024', 'Description-module__container__fixture'],
        ['9414', 'Preston2jager', 'on Jan 24, 2024', 'Description-module__container__fixture'],
        ['10084', 'kikyoulg', 'on Dec 6, 2024', 'container__W45oI6'],
        ['9414', 'Preston2jager', 'on Jan 24, 2024', 'container__W45oI6'],
    ])('owns GitHub issue #%s anchor with %s/%s metadata in %s across full and hover translation', (number, author, date, metadataClass) => {
        const {document, core} = page(`
            <main><div data-testid="issues-list-surface"><ul><li id="modern-row">
                <div class="Title-module__container__fixture" data-listview-item-title-container="true">
                    <h3 id="modern-heading" class="Title-module__heading__fixture">
                        <a id="modern-title" class="Title-module__anchor__fixture" data-testid="issue-listitem-title-link"
                            href="https://github.com/Eugeny/tabby/issues/${number}"><span><span data-component="Text">right click not working</span></span></a>
                    </h3>
                    <span class="Title-module__trailingBadgesContainer__fixture"><button type="button" aria-label="Filter by label T: Bug">
                        <span id="modern-label" class="prc-Token-IssueLabel-2IazM LabelToken-module__IssueLabelToken__fixture"><span>T: Bug</span></span>
                    </button></span>
                </div>
                <div class="MainContent-module__container__fixture"><div class="MainContent-module__inner__fixture">
                    <div id="modern-metadata" class="${metadataClass}">
                        <span id="modern-repo">Eugeny/tabby#${number}</span><span> · <button type="button" data-testid="author-filter-link"
                            class="IssueListItem-module__authorLink__fixture"><span class="prc-VisuallyHidden-VisuallyHidden-Q0qSB">Filter by author </span>${author}</button>
                            <span id="modern-opened">opened</span> <relative-time data-testid="issue-activity-timestamp">${date}</relative-time>
                        </span>
                    </div>
                </div></div>
            </li></ul></div><article class="markdown-body"><p id="modern-prose">The author opened a reproducible issue.</p></article></main>
        `, 'https://github.com/Eugeny/tabby/issues?q=is%3Aissue%20state%3Aopen%20in%3Atitle%20%22right%20click%20not%20working%22');
        const title = document.getElementById('modern-title')!;
        const titleText = title.querySelector('[data-component="Text"]')!.firstChild!;
        const row = document.getElementById('modern-row')!;
        const metadata = document.getElementById('modern-metadata')!;
        const label = document.getElementById('modern-label')!;
        const sourceBefore = document.body.outerHTML;
        const originals = [title, metadata, label].map(element => [element, ...element.querySelectorAll('*')]);
        const originalChildren = originals.flat().map(element => [...element.childNodes]);
        const fullCandidates = core.discover(document);

        expect(fullCandidates.map(({element}) => element.id)).toEqual(['modern-title', 'modern-prose']);
        expect(fullCandidates[0]).toMatchObject({element: title, adapterId: 'github', reason: 'github-issue-or-pr-title'});
        expect(fullCandidates[0]?.nodes).toBeUndefined();
        expect(core.resolve(titleText)).toMatchObject({element: title, adapterId: 'github', reason: 'github-issue-or-pr-title'});
        expect(core.createSynchronousResolver()(titleText)?.element).toBe(title);
        // 元数据不是因字符串过滤而偶然通过：原始值可翻译，但受完整子树保护。
        expect(isMeaningfulTranslationText(`Eugeny/tabby#${number}`)).toBe(true);
        expect(isMeaningfulTranslationText('opened')).toBe(true);
        expect(hasMeaningfulTranslationTextInNodes([metadata], core.shouldStayOriginal)).toBe(false);
        for (const region of [metadata, label]) {
            expect(core.discover(region)).toEqual([]);
            expect(createTranslationSourceSnapshot(region, core.shouldStayOriginal).slots).toEqual([]);
            for (const element of [region, ...region.querySelectorAll('*')]) {
                expect(core.shouldStayOriginal(element)).toBe(true);
                expect(core.shouldIgnoreMutation(element)).toBe(true);
                expect(core.resolve(element)).toBeNull();
                expect(core.resolve(element.firstChild)).toBeNull();
            }
        }
        const snapshot = createTranslationSourceSnapshot(row, core.shouldStayOriginal);
        expect(snapshot.slots.map(({source}) => source)).toEqual(['right click not working']);
        const translatedClone = applyTranslationsToSnapshot(snapshot, ['右键单击不起作用']);
        expect(translatedClone).toContain(`Eugeny/tabby#${number}`);
        expect(translatedClone).toContain('T: Bug');
        expect(translatedClone).toContain(author);
        expect(translatedClone).toContain(date);
        // 只模拟命中坐标；站点适配、候选解析与保护判断都走真实 core。
        let hit: Node = titleText;
        const previousCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true, value: () => ({offsetNode: hit, offset: 1})});
        try {
            expect(core.resolveAtPoint(document, 10, 20)).toMatchObject({element: title, adapterId: 'github', reason: 'github-issue-or-pr-title'});
            for (const element of [metadata, ...metadata.querySelectorAll('*'), label, ...label.querySelectorAll('*')]) {
                hit = element.firstChild ?? element;
                expect(core.resolveAtPoint(document, 10, 20)).toBeNull();
            }
        } finally {
            if (previousCaret) Object.defineProperty(document, 'caretPositionFromPoint', previousCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
        }
        expect(document.body.outerHTML).toBe(sourceBefore);
        originals.flat().forEach((element, index) => {
            const children = [...element.childNodes];
            expect(children).toHaveLength(originalChildren[index]!.length);
            children.forEach((child, childIndex) => expect(child).toBe(originalChildren[index]![childIndex]));
        });
    });

    it.each([
        ['https://github.com/Eugeny/tabby/issues', ''],
        ['https://example.test/issues', 'data-testid="issues-list-surface"'],
    ])('keeps readable Description content outside the GitHub issue-list boundary at %s', (url, surfaceAttributes) => {
        const {document, core} = page(`<main><div ${surfaceAttributes}>
            <div id="readable-description" class="Description-module__container__fixture">
                <p id="description-prose">The author opened a readable description.</p>
            </div>
        </div></main>`, url);
        const description = document.getElementById('readable-description')!;
        const prose = document.getElementById('description-prose')!;
        expect(core.shouldStayOriginal(description)).toBe(false);
        expect(core.shouldIgnoreMutation(description)).toBe(false);
        expect(core.discover(document).some(({element}) => element === prose)).toBe(true);
        expect(core.resolve(prose.firstChild)?.element).toBe(prose);
    });

    it.each([
        ['missing-author', 'https://github.com/Eugeny/tabby/issues', 'data-testid="issues-list-surface"', '', '<relative-time data-testid="issue-activity-timestamp">yesterday</relative-time>'],
        ['missing-timestamp', 'https://github.com/Eugeny/tabby/issues', 'data-testid="issues-list-surface"', '<button data-testid="author-filter-link">Fixture Author</button>', ''],
        ['outside-surface', 'https://github.com/Eugeny/tabby/issues', '', '<button data-testid="author-filter-link">Fixture Author</button>', '<relative-time data-testid="issue-activity-timestamp">yesterday</relative-time>'],
        ['other-host', 'https://example.test/issues', 'data-testid="issues-list-surface"', '<button data-testid="author-filter-link">Fixture Author</button>', '<relative-time data-testid="issue-activity-timestamp">yesterday</relative-time>'],
    ])('keeps current metadata-container lookalike prose readable at %s', (_variant, url, surfaceAttributes, author, timestamp) => {
        const {document, core} = page(`<main><div ${surfaceAttributes}><div id="lookalike" class="container__W45oI6">
            <p id="lookalike-prose">The author opened a readable description with ordinary metadata words.</p>
            <span>${author}${timestamp}</span></div></div></main>`, url);
        const container = document.getElementById('lookalike')!;
        const prose = document.getElementById('lookalike-prose')!;
        expect(core.shouldStayOriginal(container)).toBe(false);
        expect(core.shouldIgnoreMutation(container)).toBe(false);
        expect(core.discover(document).some(({element}) => element === prose)).toBe(true);
        expect(core.resolve(prose.firstChild)?.element).toBe(prose);
    });

    it('keeps GitHub issue-detail labels and activity metadata original while translating body prose', () => {
        const {document, core} = page(`
            <main>
                <h1>
                    <bdi id="detail-title" class="markdown-title" data-testid="issue-title">right click not working</bdi>
                </h1>
                <div data-testid="issue-body">
                    <div class="IssueBodyHeader-module__IssueBodyHeaderContainer__fixture">
                        <a data-testid="issue-body-header-author" href="/kikyoulg">kikyoulg</a>
                        <span>opened </span>
                        <a data-testid="issue-body-header-link" href="#issue-10084">
                            <relative-time>on Dec 6, 2024</relative-time>
                        </a>
                    </div>
                    <div data-testid="issue-body-viewer">
                        <div class="markdown-body" data-testid="markdown-body">
                            <p id="issue-body-copy">Paste or menu both not working.</p>
                        </div>
                    </div>
                </div>
                <div data-testid="sidebar-labels-section">
                    <h3>Labels</h3>
                    <div data-testid="issue-labels">
                        <a href="/Eugeny/tabby/issues?q=label%3A%22T%3A%20Bug%22">
                            <span class="prc-Token-TokenBase-te5-F prc-Token-IssueLabel-2IazM">
                                <span>T: Bug</span>
                            </span>
                        </a>
                    </div>
                </div>
            </main>
        `, 'https://github.com/Eugeny/tabby/issues/10084');
        const title = document.querySelector('#detail-title')!;
        const body = document.querySelector('#issue-body-copy')!;
        const activityHeader = document.querySelector('[class*="IssueBodyHeader-module__IssueBodyHeaderContainer"]')!;
        const labels = document.querySelector('[data-testid="issue-labels"]')!;
        const candidates = core.discover(document);

        expect(candidates.find((candidate) => candidate.element === title))
            .toMatchObject({adapterId: 'github'});
        expect(candidates.find((candidate) => candidate.element === body))
            .toMatchObject({adapterId: 'github', reason: 'github-markdown-prose'});
        expect(core.resolve(activityHeader.querySelector('a')?.firstChild)).toBeNull();
        expect(core.resolve(labels.querySelector('span')?.firstChild)).toBeNull();
        expect(core.shouldStayOriginal(activityHeader)).toBe(true);
        expect(core.shouldStayOriginal(labels)).toBe(true);
        expect(core.shouldIgnoreMutation(activityHeader)).toBe(true);
        expect(core.shouldIgnoreMutation(labels)).toBe(true);
    });

    it('keeps X usernames out of full and hover translation candidates', () => {
        const {document, core} = page(`
            <main>
                <article>
                    <div id="user-name" data-testid="User-Name">
                        <a href="/example-user">
                            <span>Example User</span>
                            <span>@example_user</span>
                        </a>
                    </div>
                    <div id="tweet-text" data-testid="tweetText">Translate this X post.</div>
                </article>
            </main>
        `, 'https://x.com/home');
        const userName = document.querySelector('#user-name')!;
        const tweetText = document.querySelector('#tweet-text')!;

        expect(core.discover(document).map((candidate) => candidate.element.id)).toEqual(['tweet-text']);
        expect(core.discover(document).find((candidate) => candidate.element === tweetText))
            .toMatchObject({adapterId: 'x', reason: 'x-post-text'});
        expect(core.resolve(userName.querySelector('span')?.firstChild)).toBeNull();
        expect(core.resolve(tweetText.firstChild)?.element).toBe(tweetText);
    });

    it('keeps an exact adapter target out of an ancestor inline run', () => {
        const {document, core} = page(`
            <main><div id="row">
                <a id="pr-title" class="markdown-title">Fix partial pull-request translation</a>
                <p>Block child that makes the row produce an inline run.</p>
            </div></main>
        `, 'https://github.com/FluentRead/FluentRead/pulls');
        const candidates = [...core.discoverSteps(document)]
            .flatMap((step) => step.candidate ? [step.candidate] : []);
        const explicit = candidates.find((candidate) => candidate.adapterId === 'github')!;
        const generic = candidates.find((candidate) =>
            candidate.nodes?.includes(document.querySelector('#pr-title') as ChildNode));
        const genericEquivalent = {...explicit, adapterId: undefined, reason: 'generic-inline-run'};

        expect(explicit).toBeDefined();
        expect(generic).toBeUndefined();
        expect(selectPreferredTranslationCandidate(explicit, genericEquivalent)).toBe(explicit);
        expect(selectPreferredTranslationCandidate(genericEquivalent, explicit)).toBe(explicit);
        expect(core.discover(document).find((candidate) => candidate.element.id === 'pr-title'))
            .toMatchObject({adapterId: 'github', reason: 'github-markdown-title'});
    });

    it('keeps ordinary inline siblings when an atomic target is the only barrier', () => {
        const {document, core} = page(`
            <main><div id="row">Readable prose before the title.
                <a id="pr-title" class="markdown-title">Fix partial pull-request translation</a>
                Readable prose after the title.</div></main>
        `, 'https://github.com/FluentRead/FluentRead/pulls');
        const row = document.querySelector('#row')!;
        const title = document.querySelector('#pr-title')!;
        const before = row.childNodes[0]!;
        const after = row.childNodes[2]!;
        const candidates = core.discover(document);
        const inlineRuns = candidates.filter((candidate) => candidate.reason === 'generic-inline-run');

        expect(candidates.find((candidate) => candidate.element === title))
            .toMatchObject({adapterId: 'github', reason: 'github-markdown-title'});
        expect(inlineRuns.map((candidate) => candidate.nodes)).toEqual([[before], [after]]);
        expect(core.resolve(before)?.nodes).toEqual([before]);
        expect(core.resolve(title)?.element).toBe(title);
        expect(core.resolve(after)?.nodes).toEqual([after]);
    });

    it('prefers an atomic self target over inline runs inside that target', () => {
        const {document} = parseHTML(`
            <html><body><main><div id="forced">Readable direct introduction.
                <p>Readable nested block.</p></div></main></body></html>
        `);
        const adapter = createDeclarativeAdapter({
            id: 'atomic-mixed-target',
            hosts: ['example.test'],
            targets: [{selector: '#forced', reason: 'atomic-mixed-target', atomic: true}],
        });
        const core = createTranslationCore({url: new URL('https://example.test'), adapters: [adapter]});
        const forced = document.querySelector('#forced')!;
        const directText = forced.firstChild!;

        expect(core.discover(document)).toEqual([
            expect.objectContaining({element: forced, adapterId: 'atomic-mixed-target'}),
        ]);
        expect(core.resolve(directText)).toMatchObject({
            element: forced,
            adapterId: 'atomic-mixed-target',
        });
        expect(core.resolve(directText)?.nodes).toBeUndefined();
    });

    it('prunes GitHub quick-search controlled UI', () => {
        const {document, core} = page(`
            <main><dialog open aria-label="Quick search"><p id="search-result">Search suggestion text.</p></dialog>
            <p id="body-copy">Repository body sentence.</p></main>
        `, 'https://github.com/FluentRead/FluentRead/pulls');

        const ids = core.discover(document).map((item) => item.element.id);
        expect(ids).not.toContain('search-result');
        expect(ids).toContain('body-copy');
        expect(core.resolve(document.querySelector('#search-result')?.firstChild)).toBeNull();
    });

    it('translates GitHub markdown prose inside live-updatable conversation containers', () => {
        const {document, core} = page(`
            <main>
                <div class="js-socket-channel js-updatable-content">
                    <div class="comment-body markdown-body">
                        <h2 id="change-heading">What changed</h2>
                        <ul><li id="change-item">Preserve Quick Search during translation.</li></ul>
                        <p id="change-reason">GitHub mounts the search interface dynamically.</p>
                    </div>
                </div>
            </main>
        `, 'https://github.com/FluentRead/FluentRead/pull/428');

        const candidates = core.discover(document);
        const ids = candidates.map((item) => item.element.id);
        expect(ids).toEqual(expect.arrayContaining(['change-heading', 'change-item', 'change-reason']));
        expect(candidates.filter((item) => item.adapterId === 'github')).toHaveLength(3);
        expect(core.shouldStayOriginal(document.querySelector('#change-heading')!)).toBe(false);
        expect(core.shouldIgnoreMutation(document.querySelector('#change-heading')!)).toBe(false);
    });

    it.each(['header', 'nav', 'aside', 'footer'])(
        'keeps a linked H1 translatable inside structural <%s> chrome',
        (containerTag) => {
            const {document, core} = page(`
                <${containerTag}>
                    <h1 id="page-heading"><a href="/guide"><span>Project setup guide</span></a></h1>
                    <p id="chrome-copy">Account navigation copy.</p>
                </${containerTag}>
            `, 'https://example.test/docs');
            const heading = document.querySelector('#page-heading')!;

            expect(core.discover(document)).toEqual([
                expect.objectContaining({element: heading, reason: 'generic-readable-block'}),
            ]);
            expect(core.resolve(document.querySelector('#page-heading span')?.firstChild)).toMatchObject({
                element: heading,
                reason: 'generic-readable-block',
            });
            expect(core.resolve(document.querySelector('#chrome-copy')?.firstChild)).toBeNull();
        },
    );

    it('keeps heading text beside an interactive control as its own inline run', () => {
        const {document, core} = page(`
            <main>
                <h1 id="page-heading">Install FluentRead <button id="copy-button">Copy</button></h1>
            </main>
        `, 'https://example.test/docs');
        const headingText = document.querySelector('#page-heading')?.firstChild;
        const button = document.querySelector('#copy-button')!;
        const candidates = core.discover(document);
        const heading = candidates.find((candidate) => candidate.element.id === 'page-heading');

        expect(candidates.map((candidate) => candidate.element.id)).toEqual(['copy-button', 'page-heading']);
        expect(heading?.nodes).toEqual([headingText]);
        expect(heading?.nodes).not.toContain(button);
        expect(core.resolve(headingText)).toMatchObject({element: document.querySelector('#page-heading')});
        expect(core.resolve(button)).toMatchObject({element: button, kind: 'control'});
    });

    it('keeps mutation exclusion separate from translation exclusion', () => {
        const {document} = parseHTML(`
            <html><body><main>
                <div id="ticker"><p id="dynamic-copy">A controlled live result.</p></div>
                <p id="static-copy">A stable article sentence.</p>
            </main></body></html>
        `);
        const adapter = createDeclarativeAdapter({
            id: 'controlled-ui',
            hosts: ['example.test'],
            mutationExclude: [{selector: '#ticker', reason: 'controlled-live-region'}],
        });
        const core = createTranslationCore({
            url: new URL('https://example.test'),
            adapters: [adapter],
        });
        const ticker = document.querySelector('#ticker')!;
        const copy = document.querySelector('#dynamic-copy')!;

        expect(core.shouldIgnoreMutation(ticker)).toBe(true);
        expect(core.shouldIgnoreMutation(copy)).toBe(true);
        expect(core.shouldStayOriginal(copy)).toBe(false);
        expect(core.discover(document).map((item) => item.element.id)).toContain('dynamic-copy');
    });

    it('keeps GNU Texinfo navigation panels original while targeting prose', () => {
        const {document, core} = page(`
            <div class="section-level-extent">
                <div class="nav-panel"><p id="navigation">Next: Definitions, Up: Introduction</p></div>
                <p id="manual-copy">Bash is a command language interpreter for the GNU operating system.</p>
            </div>
        `, 'https://www.gnu.org/software/bash/manual/html_node/What-is-Bash_003f.html');

        expect(core.discover(document).map((item) => item.element.id)).toEqual(['manual-copy']);
        expect(core.resolve(document.querySelector('#navigation'))).toBeNull();
    });

    it('handles stale or invalid site selectors without aborting discovery', () => {
        const {document} = parseHTML('<html><body><main><p id="safe">Readable fallback prose.</p></main></body></html>');
        const adapter = createDeclarativeAdapter({
            id: 'broken-selector',
            hosts: ['example.test'],
            prune: [{selector: '[invalid=', reason: 'invalid'}],
            targets: [{selector: ':not(', reason: 'invalid-target'}],
        });
        const core = createTranslationCore({url: new URL('https://example.test'), adapters: [adapter]});

        expect(core.discover(document).map((item) => item.element.id)).toEqual(['safe']);
    });

    it('drops one invalid selector without disabling valid selectors in the same rule', () => {
        const {document} = parseHTML('<html><body><main><p id="safe">Readable fallback prose.</p></main></body></html>');
        const adapter = createDeclarativeAdapter({
            id: 'partially-broken-selector',
            hosts: ['example.test'],
            targets: [{
                selector: [':not(', '#safe'],
                reason: 'valid-selector-survives',
            }],
        });
        const core = createTranslationCore({url: new URL('https://example.test'), adapters: [adapter]});

        expect(core.discover(document)[0]).toMatchObject({
            element: document.querySelector('#safe'),
            adapterId: 'partially-broken-selector',
            reason: 'valid-selector-survives',
        });
    });

    it('combines selector lists so a generic adapter miss does not repeat ancestor walks', () => {
        const {document} = parseHTML('<html><body><main><p id="safe">Readable fallback prose.</p></main></body></html>');
        const adapter = createDeclarativeAdapter({
            id: 'selector-cost',
            hosts: ['example.test'],
            prune: [{
                selector: Array.from({length: 20}, (_, index) => `.never-prune-${index}`),
                reason: 'never-prune',
            }],
            targets: [{
                selector: Array.from({length: 20}, (_, index) => `.never-target-${index}`),
                reason: 'never-target',
                match: 'closest',
            }],
        });
        const target = document.querySelector('#safe')!;
        const closest = vi.spyOn(target, 'closest');

        expect(adapter.decide(target, {url: new URL('https://example.test')})).toEqual({kind: 'pass'});
        expect(closest).toHaveBeenCalledTimes(2);
    });

    it('isolates faulty adapters and preserves registration order for equal priorities', () => {
        const {document} = parseHTML('<html><body><main><p id="safe">Readable fallback prose.</p></main></body></html>');
        const faulty = {
            id: 'faulty',
            priority: 100,
            matches: () => true,
            decide: () => { throw new Error('adapter failure'); },
            shouldStayOriginal: () => { throw new Error('adapter failure'); },
            shouldOmitFromTranslation: () => { throw new Error('adapter failure'); },
        };
        const first = createDeclarativeAdapter({
            id: 'z-first-registered',
            priority: 50,
            hosts: ['example.test'],
            targets: [{selector: '#safe', reason: 'first-wins'}],
        });
        const second = createDeclarativeAdapter({
            id: 'a-second-registered',
            priority: 50,
            hosts: ['example.test'],
            targets: [{selector: '#safe', reason: 'second-loses'}],
        });
        const core = createTranslationCore({
            url: new URL('https://example.test'),
            adapters: [faulty, first, second],
        });

        expect(core.shouldOmitFromTranslation(document.querySelector('#safe')!)).toBe(false);
        expect(core.discover(document)[0]).toMatchObject({
            adapterId: 'z-first-registered',
            reason: 'first-wins',
        });
    });

    it('continues into children when a forced target is stale or explicitly non-atomic', () => {
        const {document} = parseHTML(`
            <html><body><main><div id="wrapper">Readable direct intro.
                <p id="child">Readable child paragraph.</p></div>
            <div id="empty"></div></main></body></html>
        `);
        const stale = {
            id: 'stale-target',
            matches: () => true,
            decide: (element: Element) => element.id === 'wrapper'
                ? {kind: 'force-target' as const, target: document.querySelector('#empty')!, reason: 'stale'}
                : {kind: 'pass' as const},
        };
        const nonAtomic = {
            id: 'non-atomic-target',
            matches: () => true,
            decide: (element: Element) => element.id === 'wrapper'
                ? {kind: 'force-target' as const, reason: 'container', atomic: false}
                : {kind: 'pass' as const},
        };

        const staleCore = createTranslationCore({url: new URL('https://example.test'), adapters: [stale]});
        expect(staleCore.discover(document).map((candidate) => candidate.element.id)).toContain('child');

        const nonAtomicCore = createTranslationCore({url: new URL('https://example.test'), adapters: [nonAtomic]});
        const candidates = nonAtomicCore.discover(document);
        expect(candidates.map((candidate) => candidate.element.id)).toEqual(['child', 'wrapper']);
        expect(candidates.find((candidate) => candidate.element.id === 'wrapper')?.nodes).toHaveLength(1);
        expect(nonAtomicCore.resolve(document.querySelector('#child'))?.element.id).toBe('child');
        expect(nonAtomicCore.resolve(document.querySelector('#wrapper')?.firstChild)?.nodes)
            .toEqual(candidates.find((candidate) => candidate.element.id === 'wrapper')?.nodes);
    });

    it('allows an adapter to force the same structural target for full and hover', () => {
        const {document} = parseHTML(`
            <html><body><header id="forced"><span id="hit">Readable structural prose.</span></header></body></html>
        `);
        const adapter = createDeclarativeAdapter({
            id: 'forced-header',
            hosts: ['example.test'],
            targets: [{selector: '#forced', reason: 'explicit-header', atomic: true}],
        });
        const core = createTranslationCore({url: new URL('https://example.test'), adapters: [adapter]});

        expect(core.discover(document).map((candidate) => candidate.element.id)).toEqual(['forced']);
        expect(core.resolve(document.querySelector('#hit'))?.element.id).toBe('forced');
    });

    it('bounds discovery work for a single huge inline subtree', () => {
        const {document} = parseHTML('<html><body><main><p id="huge"></p></main></body></html>');
        const huge = document.querySelector('#huge')!;
        for (let index = 0; index < 5000; index += 1) {
            huge.appendChild(document.createTextNode(index === 0 ? 'Readable prose.' : ' ·'));
        }
        const core = createTranslationCore({url: new URL('https://example.test')});
        const steps = core.discoverSteps(document);
        let candidate: ReturnType<typeof core.discover>[number] | undefined;
        for (const step of steps) candidate ??= step.candidate;

        expect(candidate?.element.id).toBe('huge');
    });

    it('walks deeply nested DOM iteratively without overflowing the call stack', () => {
        const {document} = parseHTML('<html><body><main id="root"></main></body></html>');
        let parent = document.querySelector('#root')!;
        for (let index = 0; index < 400; index += 1) {
            const child = document.createElement('div');
            parent.appendChild(child);
            parent = child;
        }
        const paragraph = document.createElement('p');
        paragraph.id = 'deep-prose';
        paragraph.textContent = 'A readable sentence at the deepest level.';
        parent.appendChild(paragraph);

        expect(candidateIds(document)).toEqual(['deep-prose']);
    });

    it('filters identifiers and pure numeric metadata', () => {
        const ids = candidateIds(parseHTML(`
            <html><body><main>
                <p id="hash">a1b2c3d4</p>
                <p id="number">2026-08-18</p>
                <p id="domain">dash-overflow.net</p>
                <p id="words">A meaningful release description.</p>
            </main></body></html>
        `).document);

        expect(ids).toEqual(['words']);
        expect(isIdentifierLikeText('kubernetes.nginx.org')).toBe(true);
        expect(isIdentifierLikeText('https://github.com/github/gitignore')).toBe(true);
        expect(isIdentifierLikeText('the guide')).toBe(false);
    });

    it('shares the unified language decision: short CJK needs script evidence and ambiguous Latin words stay translatable', () => {
        expect(shouldSkipTranslationForTarget('今日は良い天気です。', 'ja-JP')).toBe(true);
        expect(shouldSkipTranslationForTarget('今日は良い天気です。', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('今日は良い天気です。', 'ko')).toBe(false);
        expect(shouldSkipTranslationForTarget('設定を翻訳', 'ja-JP')).toBe(true);
        expect(shouldSkipTranslationForTarget('設定を翻訳', 'zh-CN')).toBe(false);
        expect(shouldSkipTranslationForTarget('설정 번역', 'ko-KR')).toBe(true);
        expect(shouldSkipTranslationForTarget('설정 번역', 'zh-CN')).toBe(false);
        expect(shouldSkipTranslationForTarget('설정 번역', 'ja')).toBe(false);
        expect(shouldSkipTranslationForTarget('あ안', 'ja')).toBe(false);
        expect(shouldSkipTranslationForTarget('あ안', 'ko')).toBe(false);
        expect(shouldSkipTranslationForTarget('日本語です Café', 'ja')).toBe(false);

        expect(shouldSkipTranslationForTarget('翻译设置', 'zh-CN')).toBe(true);
        expect(shouldSkipTranslationForTarget('翻译设置', 'zh-Hans')).toBe(true);
        expect(shouldSkipTranslationForTarget('翻译设置', 'zh-SG')).toBe(true);
        expect(shouldSkipTranslationForTarget('翻译设置', 'zh-Hant')).toBe(false);
        expect(shouldSkipTranslationForTarget('翻译设置', 'zh-TW')).toBe(false);
        expect(shouldSkipTranslationForTarget('翻译设置', 'zh')).toBe(true);
        expect(shouldSkipTranslationForTarget('翻译设置', 'ja-JP')).toBe(false);
        expect(shouldSkipTranslationForTarget('繁體中文測試', 'zh-Hant')).toBe(true);
        expect(shouldSkipTranslationForTarget('繁體中文測試', 'zh-TW')).toBe(true);
        expect(shouldSkipTranslationForTarget('繁體中文測試', 'zh-HK')).toBe(true);
        expect(shouldSkipTranslationForTarget('繁體中文測試', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('繁體中文測試', 'zh-CN')).toBe(false);
        expect(shouldSkipTranslationForTarget('繁體中文測試', 'zh')).toBe(false);
        expect(shouldSkipTranslationForTarget('繁體中文測試', 'ja-JP')).toBe(false);
        expect(shouldSkipTranslationForTarget('这是繁體中文測試', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('这是繁體中文測試', 'zh-Hant')).toBe(false);
        expect(shouldSkipTranslationForTarget('这是简体中文測試', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('這是繁體中文测试', 'zh-Hant')).toBe(false);
        expect(shouldSkipTranslationForTarget('繁體中文 English', 'zh-Hant')).toBe(false);
        expect(shouldSkipTranslationForTarget('呢個係繁體嘅廣東話。', 'zh-Hant')).toBe(false);
        expect(shouldSkipTranslationForTarget('繁體中文測試', 'yue-Hant')).toBe(false);
        expect(shouldSkipTranslationForTarget('日本語文章', 'zh-Hans')).toBe(false);
        expect(shouldSkipTranslationForTarget('日本語文章', 'ja')).toBe(false);
        expect(shouldSkipTranslationForTarget('時間', 'zh-Hant')).toBe(false);
        expect(shouldSkipTranslationForTarget('云々', 'zh-Hans')).toBe(false);

        expect(shouldSkipTranslationForTarget('Bonjour le monde.', 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget('Hallo Welt.', 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget('Settings', 'en')).toBe(false);
        expect(shouldSkipTranslationForTarget('Pull requests', 'zh-CN')).toBe(false);
        expect(shouldSkipTranslationForTarget('API', 'zh-CN')).toBe(false);
        expect(shouldSkipTranslationForTarget('Paramètres', 'fr')).toBe(false);
        expect(shouldSkipTranslationForTarget('漢字', 'en')).toBe(false);

        expect(shouldSkipTranslationForTarget('', 'zh-CN')).toBe(true);
        expect(shouldSkipTranslationForTarget('   ', 'ja')).toBe(true);
        expect(shouldSkipTranslationForTarget('2026-08-25', 'en')).toBe(true);
        expect(shouldSkipTranslationForTarget('123 / 456', 'zh-Hans')).toBe(true);
        expect(isMeaningfulTranslationText('!!!')).toBe(false);
        expect(isMeaningfulTranslationText('https://example.test/docs')).toBe(false);
        expect(isMeaningfulTranslationText('dev@example.test')).toBe(false);
        expect(isMeaningfulTranslationText('@maintainer')).toBe(false);
        expect(isMeaningfulTranslationText('u/reader')).toBe(false);
        expect(isMeaningfulTranslationText('#1234')).toBe(false);
        expect(isMeaningfulTranslationText('translationCore.ts')).toBe(false);
        expect(isMeaningfulTranslationText('Readable article summary')).toBe(true);
        for (let turn = 0; turn < 3; turn++) {
            expect(isMeaningfulTranslationText('你好')).toBe(true);
            expect(isMeaningfulTranslationText('𝒜🙂𝒞')).toBe(true);
            expect(isMeaningfulTranslationText('e\u0301!')).toBe(false);
            expect(isMeaningfulTranslationText('e\u0301!é')).toBe(true);
            expect(isMeaningfulTranslationText('🙂🙃')).toBe(false);
            expect(isMeaningfulTranslationText('!!!a!!!')).toBe(false);
            expect(isMeaningfulTranslationText(' !!!a\n\tβ!!! ')).toBe(true);
        }
    });

    it('最短字符阈值以空白归一后的 UTF-16 长度计算，同时保留标识符和时间过滤', () => {
        try {
            setMinimumTranslationTextLength(6);
            expect(isMeaningfulTranslationText('  Go   now  ')).toBe(true);
            expect(isMeaningfulTranslationText('  Go  ')).toBe(false);
            expect(isMeaningfulTranslationText('12:30 UTC')).toBe(false);
            expect(isMeaningfulTranslationText('https://example.test')).toBe(false);
            setMinimumTranslationTextLength(2);
            expect(isMeaningfulTranslationText('你好')).toBe(true);
            expect(isMeaningfulTranslationText('𝒜')).toBe(false);
            expect(isMeaningfulTranslationText('𝒜𝒞')).toBe(true);
            setMinimumTranslationTextLength(1);
            expect(isMeaningfulTranslationText('')).toBe(false);
            expect(isMeaningfulTranslationText('a')).toBe(false);
            expect(isMeaningfulTranslationText('Go')).toBe(true);
        } finally {
            setMinimumTranslationTextLength(2);
        }
    });

    it('长正文的可读性判断不收集与正文长度相同的字母结果数组', () => {
        const match = String.prototype.match;
        let largestLetterArray = 0;
        const probe = vi.spyOn(String.prototype, 'match').mockImplementation(function (this: string, pattern) {
            const result = match.call(this, pattern);
            if (pattern instanceof RegExp && pattern.source === '\\p{L}') {
                largestLetterArray = Math.max(largestLetterArray, result?.length ?? 0);
            }
            return result;
        });
        try {
            expect(isMeaningfulTranslationText('Readable long text with words. '.repeat(10000))).toBe(true);
            expect(isMeaningfulTranslationText('a' + '!'.repeat(100000))).toBe(false);
            expect(isMeaningfulTranslationText('a' + '!'.repeat(100000) + 'β')).toBe(true);
            expect(largestLetterArray).toBeLessThanOrEqual(2);
        } finally {
            probe.mockRestore();
        }
    });

    it('exercises URL-scoped current core wrappers without leaking cache across pages', () => {
        const locationDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'location');
        const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
        const {document} = parseHTML('<html><body><main><p id="target">Readable current page text.</p></main></body></html>');
        const target = document.querySelector('#target')!;

        try {
            Object.defineProperty(globalThis, 'location', {
                configurable: true,
                value: {href: 'https://example.test/first'},
            });
            const firstCore = getCurrentTranslationCore();
            expect(getCurrentTranslationCore()).toBe(firstCore);
            expect(getCurrentTranslationCore().resolve(target.firstChild)?.element).toBe(target);

            Object.defineProperty(globalThis, 'location', {
                configurable: true,
                value: {href: 'https://example.test/second'},
            });
            expect(getCurrentTranslationCore()).not.toBe(firstCore);

            Reflect.deleteProperty(globalThis, 'location');
            expect(getCurrentTranslationCore().url.href).toBe('https://invalid.local/');
            expect(new TranslationCandidateCore().url.href).toBe('https://invalid.local/');
            Object.defineProperty(globalThis, 'location', {
                configurable: true,
                value: {href: 'not a url'},
            });
            expect(new TranslationCandidateCore().url.href).toBe('https://invalid.local/');
            expect(getCurrentTranslationCore().url.href).toBe('https://invalid.local/');
            // 同一原始地址复用规范化结果；地址变化后仍按规范化 URL 建立新核心。
            Object.defineProperty(globalThis, 'location', {
                configurable: true,
                value: {href: 'HTTPS://Example.test/third page'},
            });
            const thirdCore = getCurrentTranslationCore();
            expect(thirdCore.url.href).toBe('https://example.test/third%20page');
            expect(getCurrentTranslationCore()).toBe(thirdCore);

            if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor);
            else Reflect.deleteProperty(globalThis, 'document');
            expect(resolveTranslationCandidateAtPoint(1, 2)).toBeNull();

            Object.defineProperty(document, 'elementFromPoint', {
                configurable: true,
                value: () => target,
            });
            Object.defineProperty(globalThis, 'document', {
                configurable: true,
                value: document,
            });
            expect(resolveTranslationCandidateAtPoint(1, 2)?.element).toBe(target);
        } finally {
            if (locationDescriptor) Object.defineProperty(globalThis, 'location', locationDescriptor);
            else Reflect.deleteProperty(globalThis, 'location');
            if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor);
            else Reflect.deleteProperty(globalThis, 'document');
        }
    });

    it('keeps DOM helper fallbacks bounded and fail-closed', () => {
        const {document} = parseHTML(`
            <html><body><main>
                <div class="fluent-read-loading"><span id="owned">Owned UI</span></div>
                <article-card id="host"></article-card>
                <p id="point">Point target text.</p>
            </main></body></html>
        `);
        const host = document.querySelector('#host')!;
        const point = document.querySelector('#point')!;
        const firstShadow = host.attachShadow({mode: 'open'});
        firstShadow.innerHTML = '<nested-card id="nested"></nested-card>';
        const nested = firstShadow.querySelector('#nested')!;
        const secondShadow = nested.attachShadow({mode: 'open'});
        secondShadow.innerHTML = '<p id="shadow-copy">Nested shadow text.</p>';
        const duplicateHost = document.createElement('duplicate-card');
        Object.defineProperty(duplicateHost, 'shadowRoot', {
            configurable: true,
            value: firstShadow,
        });
        document.body.append(duplicateHost);

        expect(safeMatches(point, ':not(')).toBe(false);
        expect(safeClosest(point, ':not(')).toBeNull();
        expect(getOpenShadowRoots(document)).toEqual([firstShadow, secondShadow]);
        expect(getOpenShadowRoots(host)).toEqual([firstShadow, secondShadow]);
        const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'document');
        try {
            Reflect.deleteProperty(globalThis, 'document');
            expect(getOpenShadowRoots({nodeType: 11, ownerDocument: null} as Node)).toEqual([]);
        } finally {
            if (documentDescriptor) Object.defineProperty(globalThis, 'document', documentDescriptor);
        }

        Object.defineProperty(document, 'elementsFromPoint', {
            configurable: true,
            value: () => [point],
        });
        expect(findElementsAtPoint(document, 10, 20)).toEqual([point]);

        Object.defineProperty(document, 'elementsFromPoint', {
            configurable: true,
            value: undefined,
        });
        Object.defineProperty(document, 'elementFromPoint', {
            configurable: true,
            value: () => point,
        });
        expect(findElementsAtPoint(document, 10, 20)).toEqual([point]);
        Object.defineProperty(document, 'elementFromPoint', {
            configurable: true,
            value: () => null,
        });
        expect(findElementsAtPoint(document, 10, 20)).toEqual([]);
        expect(findElementsAtPoint({} as Document, 10, 20)).toEqual([]);
        Object.defineProperty(document, 'elementFromPoint', {
            configurable: true,
            value: () => point,
        });

        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: point.firstChild}),
        });
        expect(findNodeAtPoint(document, 10, 20)).toBe(point.firstChild);

        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => { throw new Error('caret position unavailable'); },
        });
        Object.defineProperty(document, 'caretRangeFromPoint', {
            configurable: true,
            value: () => ({startContainer: point.firstChild}),
        });
        expect(findNodeAtPoint(document, 10, 20)).toBe(point.firstChild);

        Object.defineProperty(document, 'caretRangeFromPoint', {
            configurable: true,
            value: () => { throw new Error('caret range unavailable'); },
        });
        expect(findNodeAtPoint(document, 10, 20)).toBeNull();

        const core = createTranslationCore({url: new URL('https://example.test')});
        const shadowTarget = secondShadow.querySelector('#shadow-copy')!;
        Object.defineProperty(firstShadow, 'elementFromPoint', {
            configurable: true,
            value: () => nested,
        });
        Object.defineProperty(secondShadow, 'elementFromPoint', {
            configurable: true,
            value: () => shadowTarget,
        });
        Object.defineProperty(document, 'elementFromPoint', {
            configurable: true,
            value: () => host,
        });
        expect(core.resolveAtPoint(document, 10, 20)?.element).toBe(shadowTarget);

        Object.defineProperty(secondShadow, 'elementFromPoint', {
            configurable: true,
            value: () => null,
        });
        Object.defineProperty(document, 'elementFromPoint', {
            configurable: true,
            value: () => document.querySelector('main'),
        });
        expect(core.resolveAtPoint(document, 10, 20)).toBeNull();

        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: () => ({offsetNode: point.firstChild}),
        });
        expect(core.resolveAtPoint(document, 10, 20)?.element).toBe(point);
    });

    it.each(['<textarea id="editor"></textarea>', '<input id="editor">',
        '<div contenteditable="true"><span id="editor">Draft comment</span></div>',
        '<select id="editor"><option>Draft option</option></select>', '<select><option id="editor">Draft option</option></select>'])
    ('does not fall through an editor hit to its surrounding comment form: %s', markup => {
        const {document} = parseHTML(`<html><body><div id="form">New comment Markdown input: edit mode selected. ${markup}</div><p id="article">Readable article text.</p></body></html>`);
        const core = createTranslationCore({url: new URL('https://github.com/FluentRead/FluentRead/issues/162'), scope: 'all'});
        const editor = document.querySelector('#editor')!;
        const form = document.querySelector('#form')!;
        const article = document.querySelector('#article')!;
        Object.defineProperty(document, 'elementsFromPoint', {configurable: true, value: () => [editor, form, document.body]});
        // 浏览器的 caret API 可能把表单空白处映射到旁边的辅助文本。
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true, value: () => ({offsetNode: form.firstChild})});
        const before = document.body.innerHTML;
        expect(core.resolveAtPoint(document, 10, 20)).toBeNull();
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true, value: () => null});
        expect(core.resolveAtPoint(document, 10, 20)).toBeNull();
        expect(document.body.innerHTML).toBe(before);
        Object.defineProperty(document, 'elementsFromPoint', {configurable: true, value: () => [article, document.body]});
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true, value: () => ({offsetNode: article.firstChild})});
        expect(core.resolveAtPoint(document, 10, 20)?.element).toBe(article);
        expect(core.discover(document.body).some(candidate => candidate.element === editor)).toBe(editor.localName === 'option');
    });

    it('reads each hover hit stack once and observes changed content on the next call', () => {
        const {document, core} = page('<div id="host"></div><p id="next">Updated ordinary reading text.</p>');
        const host = document.querySelector('#host')!;
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p id="target">Original shadow reading text.</p>';
        const target = shadow.querySelector('#target')!;
        const next = document.querySelector('#next')!;
        const documentHit = vi.fn(() => [host, document.body]);
        const shadowHit = vi.fn(() => [target]);
        Object.defineProperty(document, 'elementsFromPoint', {configurable: true, value: documentHit});
        Object.defineProperty(shadow, 'elementsFromPoint', {configurable: true, value: shadowHit});
        expect(core.resolveAtPoint(document, 10, 20)?.element).toBe(target);
        expect(documentHit).toHaveBeenCalledTimes(1);
        expect(shadowHit).toHaveBeenCalledTimes(1);

        documentHit.mockImplementation(() => [next, document.body]);
        host.remove();
        expect(core.resolveAtPoint(document, 10, 20)?.element).toBe(next);
        expect(documentHit).toHaveBeenCalledTimes(2);
        expect(shadowHit).toHaveBeenCalledTimes(1);

        next.setAttribute('contenteditable', 'true');
        expect(core.resolveAtPoint(document, 10, 20)).toBeNull();
        expect(documentHit).toHaveBeenCalledTimes(3);
    });

    it('discovers an aliased shadow tree once without duplicating translation owners', () => {
        const {document, core} = page('<div id="host"></div><div id="alias"></div>');
        const shadow = document.querySelector('#host')!.attachShadow({mode: 'open'});
        shadow.innerHTML = '<p id="target">Readable shadow content.</p>';
        Object.defineProperty(document.querySelector('#alias')!, 'shadowRoot', {value: shadow});
        const target = shadow.querySelector('#target')!;
        const before = shadow.innerHTML;
        const steps = [...core.discoverSteps(document)];
        expect(steps.filter(step => step.element === target && step.phase === 'enter')).toHaveLength(1);
        expect(steps.filter(step => step.candidate?.element === target)).toHaveLength(1);
        expect(shadow.innerHTML).toBe(before);
    });

    it('keeps shadow editors opaque while preserving visible button input labels', () => {
        const {document} = parseHTML('<html><body><div id="host"></div><input id="button" type="submit" value="Save comment"></body></html>');
        const core = createTranslationCore({url: new URL('https://example.test'), scope: 'all'});
        const host = document.querySelector('#host')!;
        const shadow = host.attachShadow({mode: 'open'});
        shadow.innerHTML = '<div>Markdown editor instructions <textarea></textarea></div>';
        Object.defineProperty(document, 'elementsFromPoint', {configurable: true, value: () => [host, document.body]});
        Object.defineProperty(shadow, 'elementsFromPoint', {configurable: true, value: () => [shadow.querySelector('textarea'), shadow.querySelector('div')]});
        expect(core.resolveAtPoint(document, 1, 1)).toBeNull();
        const button = document.querySelector('#button')!;
        Object.defineProperty(document, 'elementsFromPoint', {configurable: true, value: () => [button, document.body]});
        expect(core.resolveAtPoint(document, 1, 1)?.element).toBe(button);
    });

    it('rejects malformed slot packets and detects computed line clamps defensively', () => {
        const packet = serializeTranslationSlots([' Alpha ', 'Beta']);
        const translated = `${packet.starts[0]}一${packet.ends[0]}\n${packet.starts[1]}二${packet.ends[1]}`;

        expect(packet.starts[0]).toMatch(/^___FLUENTREAD_[a-z0-9_-]+_0_BEGIN___$/u);
        expect(parseTranslationSlots(packet, translated)).toEqual(['一', '二']);
        expect(parseTranslationSlots({...packet, ends: packet.ends.slice(1)}, translated)).toBeNull();
        expect(parseTranslationSlots({...packet, starts: ['', packet.starts[1]]}, translated)).toBeNull();
        expect(parseTranslationSlots(packet, `${packet.starts[0]}一${packet.starts[0]}二${packet.ends[0]}`)).toBeNull();
        expect(parseTranslationSlots(
            packet,
            `${packet.starts[0]}一${packet.starts[1]}${packet.ends[0]}${packet.starts[1]}二${packet.ends[1]}`,
        )).toBeNull();
        expect(parseTranslationSlots(packet, `${packet.starts[0]}一`)).toBeNull();
        expect(parseTranslationSlots(packet, `${translated}\nextra prose`)).toBeNull();
        expect(serializeTranslationSlots(['Gamma'], '!!!').starts[0]).toBe('___FLUENTREAD_slots_0_BEGIN___');

        const {document} = parseHTML('<html><body><p id="target">Clamped text.</p></body></html>');
        const target = document.querySelector('#target') as HTMLElement;

        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => { throw new Error('style failed'); },
        });
        expect(hasActiveTranslationLineClamp(target)).toBe(false);
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => null,
        });
        expect(hasActiveTranslationLineClamp(target)).toBe(false);
        for (const value of ['', 'none', 'normal', 'auto', 'unset', 'initial', 'not-a-number']) {
            Object.defineProperty(document.defaultView, 'getComputedStyle', {
                configurable: true,
                value: () => ({
                    webkitLineClamp: value,
                    getPropertyValue: () => '',
                }),
            });
            expect(hasActiveTranslationLineClamp(target)).toBe(false);
        }
        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => ({
                webkitLineClamp: '',
                getPropertyValue: (property: string) => property === 'line-clamp' ? '3' : '',
            }),
        });
        expect(hasActiveTranslationLineClamp(target)).toBe(true);

        const originalCreateTreeWalker = document.createTreeWalker;
        Object.defineProperty(document, 'createTreeWalker', {
            configurable: true,
            value: undefined,
        });
        expect(collectLiveTranslationTextSlots(target)).toEqual([]);
        expect(createTranslationSourceSnapshot(target).slots).toEqual([]);
        expect(extractTranslationText(target)).toBe('');
        Object.defineProperty(document, 'createTreeWalker', {
            configurable: true,
            value: originalCreateTreeWalker,
        });

        const nullText = document.createTextNode('Readable text hidden by null nodeValue.');
        const nullDirectHost = document.createElement('p');
        nullDirectHost.append(nullText);
        document.body.append(nullDirectHost);
        Object.defineProperty(nullText, 'nodeValue', {
            configurable: true,
            get: () => null,
        });
        const nullTextHost = document.createElement('p');
        const nullWalkerText = document.createTextNode('Walker text hidden by null nodeValue.');
        Object.defineProperty(nullWalkerText, 'nodeValue', {
            configurable: true,
            get: () => null,
        });
        nullTextHost.append(nullWalkerText);
        document.body.append(nullTextHost);
        expect(extractTranslationTextFromNodes([nullText])).toBe('');
        expect(extractTranslationText(nullTextHost)).toBe('');
        expect(collectLiveTranslationTextSlots(nullTextHost)).toEqual([]);
        expect(createTranslationSourceSnapshot(nullTextHost).slots).toEqual([]);
        expect(hasMeaningfulTranslationTextInNodes([nullTextHost])).toBe(false);
    });

    it('honors declarative path gates and fails closed for invalid pathname patterns', () => {
        const adapter = createDeclarativeAdapter({
            id: 'path-gated',
            hosts: [{hostname: 'example.test', includeSubdomains: true}],
            pathnames: [/^\/docs\//u],
            targets: [{selector: '.article-copy', reason: 'path-copy'}],
            keepOriginal: [{selector: '.token', reason: 'secret'}],
            mutationExclude: [{selector: '.live-widget', reason: 'dynamic'}],
        });
        const brokenPath = createDeclarativeAdapter({
            id: 'broken-path',
            hosts: ['example.test'],
            pathnames: [{source: '[', flags: 'u'} as RegExp],
            targets: [{selector: '.article-copy', reason: 'path-copy'}],
        });
        const {document} = parseHTML(`
            <html><body><main>
                <p class="article-copy" id="copy">Readable article text.</p>
                <code class="token" id="token">API_TOKEN</code>
                <div class="live-widget" id="widget"></div>
            </main></body></html>
        `);

        expect(adapter.matches(new URL('https://sub.example.test/docs/page'))).toBe(true);
        expect(adapter.matches(new URL('https://sub.example.test/blog'))).toBe(false);
        expect(adapter.matches(new URL('https://other.test/docs/page'))).toBe(false);
        expect(brokenPath.matches(new URL('https://example.test/docs/page'))).toBe(false);
        expect(adapter.decide(document.querySelector('#copy')!, {url: new URL('https://sub.example.test/docs/page')}))
            .toMatchObject({kind: 'force-target', reason: 'path-copy'});
        expect(adapter.shouldStayOriginal?.(document.querySelector('#token')!, {url: new URL('https://sub.example.test/docs/page')}))
            .toBe(true);
        expect(adapter.shouldIgnoreMutation?.(document.querySelector('#widget')!, {url: new URL('https://sub.example.test/docs/page')}))
            .toBe(true);
        expect(adapter.decide({ownerDocument: null} as unknown as Element, {url: new URL('https://sub.example.test/docs/page')}))
            .toEqual({kind: 'pass'});
    });

    it('covers adapter failure isolation and explicit candidate precedence', () => {
        const {document} = parseHTML(`
            <html><body><main>
                <div id="pruned"><p id="pruned-child">Pruned child text.</p></div>
                <p id="skip">Skipped self text.</p>
                <button id="forced-button">Confirm action</button>
                <div id="atomic-wrapper">Before <span id="atomic-child">Atomic child text.</span> After</div>
            </main></body></html>
        `);
        const pruned = document.querySelector('#pruned')!;
        const skip = document.querySelector('#skip')!;
        const forcedButton = document.querySelector('#forced-button')!;
        const atomicChild = document.querySelector('#atomic-child')!;
        const badMatches = {
            id: 'bad-matches',
            priority: undefined,
            matches: () => { throw new Error('matches failed'); },
            decide: () => ({kind: 'force-target' as const, reason: 'never'}),
        };
        const adapter = {
            id: 'edge-adapter',
            matches: () => true,
            decide: (element: Element) => {
                if (element === pruned) return {kind: 'prune-subtree' as const, reason: 'private'};
                if (element === skip) return {kind: 'skip-self' as const, reason: 'skip'};
                if (element === forcedButton) return {kind: 'force-target' as const, reason: 'button'};
                if (element === atomicChild) return {kind: 'force-target' as const, reason: 'atomic'};
                if (element.id === 'non-atomic-inline') {
                    return {kind: 'force-target' as const, reason: 'non-atomic-inline', atomic: false};
                }
                if (element.id === 'stale-text-target') {
                    return {
                        kind: 'force-target' as const,
                        reason: 'stale-text-target',
                        target: document.createTextNode('not an element') as unknown as Element,
                    };
                }
                return {kind: 'pass' as const};
            },
            shouldStayOriginal: () => { throw new Error('stay original failed'); },
            shouldIgnoreMutation: () => { throw new Error('ignore mutation failed'); },
        };
        const keepOriginal = {
            id: 'keep-original',
            matches: () => true,
            decide: () => ({kind: 'pass' as const}),
            shouldStayOriginal: (element: Element) => element.id === 'skip',
        };
        const stale = document.createElement('p');
        stale.id = 'stale-text-target';
        stale.textContent = 'Readable stale target text.';
        document.body.append(stale);
        const core = new TranslationCandidateCore({
            url: new URL('https://example.test'),
            adapters: [badMatches, adapter],
        });
        const noPriorityA = createDeclarativeAdapter({
            id: 'no-priority-a',
            hosts: ['example.test'],
            targets: [{selector: '#skip', reason: 'a'}],
        });
        const noPriorityB = createDeclarativeAdapter({
            id: 'no-priority-b',
            hosts: ['example.test'],
            targets: [{selector: '#skip', reason: 'b'}],
        });

        expect(core.adapters.map((item) => item.id)).toEqual(['edge-adapter']);
        expect(new TranslationCandidateCore({
            url: new URL('https://example.test'),
            adapters: [noPriorityA, noPriorityB],
        }).adapters.map((item) => item.id)).toEqual(['no-priority-a', 'no-priority-b']);
        expect(core.inspect(pruned).candidate).toBeNull();
        expect(core.resolve(pruned.querySelector('#pruned-child')?.firstChild)).toBeNull();
        expect(core.inspect(skip).candidate).toBeNull();
        expect(core.inspect(stale).candidate).toBeNull();
        expect(core.inspect(forcedButton).candidate).toMatchObject({kind: 'control', reason: 'button'});
        expect(core.shouldStayOriginal(document.querySelector('main')!)).toBe(false);
        expect(core.shouldIgnoreMutation(document.querySelector('main')!)).toBe(false);
        expect(new TranslationCandidateCore({
            url: new URL('https://example.test'),
            adapters: [keepOriginal],
        }).shouldStayOriginal(skip)).toBe(true);
        expect(selectPreferredTranslationCandidate(
            {element: skip as HTMLElement, kind: 'content', reason: 'generic'},
            {element: forcedButton as HTMLElement, kind: 'content', reason: 'forced', adapterId: 'edge-adapter'},
        )?.element).toBe(forcedButton);
        expect(selectPreferredTranslationCandidate(
            {element: skip as HTMLElement, kind: 'content', reason: 'generic'},
            {element: stale as HTMLElement, kind: 'content', reason: 'generic-2'},
        )?.element).toBe(skip);

        const candidates = core.discover(document.querySelector('#atomic-wrapper')!);
        expect(candidates.map((candidate) => candidate.element.id)).toContain('atomic-child');
        expect(candidates.filter((candidate) => candidate.element.id === 'atomic-wrapper'))
            .toHaveLength(2);
        expect(core.resolve(null)).toBeNull();
        expect(core.resolve(document.createComment('not an element'))).toBeNull();
        expect(core.resolve(document.querySelector('#atomic-wrapper'))?.element.id).toBe('atomic-wrapper');

        const directBarrier = document.createElement('div');
        const barrier = document.createElement('span');
        barrier.id = 'manual-barrier';
        barrier.textContent = 'Barrier text.';
        directBarrier.append('Before barrier.', barrier, 'After barrier.');
        expect(getDirectInlineRuns(directBarrier, undefined, true, (element) => element === barrier)
            .map((run) => run.map((node) => node.textContent).join('').trim()))
            .toEqual(['Before barrier.', 'After barrier.']);

        const mixed = document.createElement('div');
        mixed.id = 'mixed-inline-resolution';
        mixed.innerHTML = [
            'Intro ',
            '<span id="pass-inline">pass inline</span>',
            '<span id="non-atomic-inline">non atomic inline</span>',
            '<span id="redirect-inline">redirected inline</span>',
            '<span id="empty-inline"></span>',
            '<span id="second-atomic-child">second atomic child</span>',
            ' Tail',
        ].join('');
        document.body.append(mixed);
        const secondAtomic = mixed.querySelector('#second-atomic-child')!;
        const redirectInline = mixed.querySelector('#redirect-inline')!;
        const mixedAdapter = {
            id: 'mixed-adapter',
            matches: () => true,
            decide: (element: Element) => {
                if (element === secondAtomic) return {kind: 'force-target' as const, reason: 'second-atomic'};
                if (element === redirectInline) {
                    return {kind: 'force-target' as const, reason: 'redirect-inline', target: mixed};
                }
                if (element.id === 'non-atomic-inline') {
                    return {kind: 'force-target' as const, reason: 'non-atomic-inline', atomic: false};
                }
                return {kind: 'pass' as const};
            },
        };
        const mixedCore = new TranslationCandidateCore({
            url: new URL('https://example.test'),
            adapters: [mixedAdapter],
        });

        expect(mixedCore.discover(mixed).map((candidate) => candidate.element.id))
            .toContain('second-atomic-child');
        expect(mixedCore.resolve(mixed)?.element).toBe(mixed);
        expect(mixedCore.resolve(mixed.querySelector('#pass-inline')?.firstChild)?.element).toBe(mixed);
        expect(mixedCore.resolve(mixed.querySelector('#empty-inline'))?.element).toBe(mixed);

        const statefulWrapper = document.createElement('div');
        statefulWrapper.id = 'stateful-wrapper';
        statefulWrapper.innerHTML = [
            'Before ',
            '<span id="stateful-child">Stateful child text.</span>',
            '<p id="stateful-block">Block child text.</p>',
            ' After',
        ].join('');
        document.body.append(statefulWrapper);
        const statefulChild = statefulWrapper.querySelector('#stateful-child')!;
        let statefulDecisions = 0;
        const statefulCore = new TranslationCandidateCore({
            url: new URL('https://example.test'),
            adapters: [{
                id: 'stateful-barrier',
                matches: () => true,
                decide: (element: Element) => {
                    if (element !== statefulChild) return {kind: 'pass' as const};
                    statefulDecisions += 1;
                    return statefulDecisions >= 2
                        ? {kind: 'force-target' as const, reason: 'late-barrier'}
                        : {kind: 'pass' as const};
                },
            }],
        });
        const statefulCandidates = statefulCore.discover(statefulWrapper);
        const statefulRunText = statefulCandidates
            .filter((candidate) => candidate.element === statefulWrapper && candidate.nodes)
            .map((candidate) => candidate.nodes?.map((node) => node.textContent).join('').trim());

        expect(statefulRunText).toEqual(['Before', 'After']);
    });

    it('keeps hover resolution inside owned wrappers and bounded stale inline probes', () => {
        const {document, core} = page(`
            <main><div id="parent">
                Intro text.
                <span data-fr-translation-segment="true" id="owned-run">Owned translated run.</span>
                <span class="fluent-read-bilingual-content" id="bilingual">Existing translation.</span>
                <span class="fluent-read-loading" id="extension-ui"><span id="extension-child">Loading</span></span>
            </div></main>
        `);
        const parent = document.querySelector('#parent')!;
        const ownedRun = document.querySelector('#owned-run')!;
        const bilingual = document.querySelector('#bilingual')!;
        const extensionUi = document.querySelector('#extension-ui')!;
        const extensionChild = document.querySelector('#extension-child')!;

        expect(core.resolve(ownedRun.firstChild)).toMatchObject({element: ownedRun, reason: 'owned-inline-run'});
        expect(core.resolve(bilingual.firstChild)?.element).toBe(parent);
        expect(core.resolve(extensionUi)?.element).toBe(parent);
        expect(core.resolve(extensionUi.firstChild)?.element).toBe(parent);
        expect(core.resolve(extensionChild.firstChild)?.element).toBe(parent);

        const budgeted = document.createElement('div');
        budgeted.id = 'budgeted';
        budgeted.append('Before budget. ');
        for (let index = 0; index < 270; index += 1) {
            const shell = document.createElement('span');
            shell.innerHTML = `<p>Nested candidate ${index} remains separate.</p>`;
            budgeted.append(shell);
        }
        budgeted.append(' After budget.');
        document.body.append(budgeted);
        const candidates = core.discover(budgeted);

        expect(candidates.length).toBeGreaterThan(200);
        expect(core.resolve(budgeted.firstChild)?.element).toBe(budgeted);
    });

    it('guards extreme text ancestry and layout edge cases without provider work', () => {
        const {document, core} = page('<main><div id="root"></div></main>');
        const shallow = document.createElement('p'); shallow.textContent = 'A readable source paragraph survives absent discovery roots.'; document.body.append(shallow);
        const sparseRoots = new Array<Node>(2); sparseRoots[1] = shallow;
        expect(hasMeaningfulTranslationTextInNodes(sparseRoots)).toBe(true);
        const root = document.querySelector('#root')!;
        let parent = root;
        for (let index = 0; index < maxComposedAncestorDepth + 2; index += 1) {
            const child = document.createElement('span');
            parent.append(child);
            parent = child;
        }
        parent.textContent = 'Deep readable text should be conservatively protected.';
        expect(hasMeaningfulTranslationTextInNodes([parent.firstChild!])).toBe(false);
        expect(isTranslationTextNodeProtected(parent.firstChild as Text)).toBe(true);
        expect(hasMeaningfulTranslationTextInNodes([document.createComment('Readable comment')])).toBe(false);
        expect(extractTranslationTextFromNodes([document.createComment('Readable comment')])).toBe('');
        const detachedText = document.createTextNode('Detached readable text.');
        expect(extractTranslationTextFromNodes([detachedText])).toBe('');

        const manyInlineChildren = document.createElement('p');
        manyInlineChildren.id = 'many-inline';
        for (let index = 0; index < 2050; index += 1) {
            const span = document.createElement('span');
            span.textContent = index === 0 ? 'Readable text.' : 'x';
            manyInlineChildren.append(span);
        }
        document.body.append(manyInlineChildren);
        expect(core.inspect(manyInlineChildren).candidate).toBeNull();
        expect(hasDirectReadableText(manyInlineChildren)).toBe(false);
        expect(getDirectInlineRuns(manyInlineChildren)).toEqual([]);

        const emptyButton = document.createElement('button');
        emptyButton.id = 'empty-button';
        document.body.append(emptyButton);
        expect(core.inspect(emptyButton).candidate).toBeNull();
        expect(classifyGenericCandidate(emptyButton)).toBeNull();

        const deepNav = document.createElement('nav');
        let structuralParent = deepNav;
        for (let index = 0; index < maxComposedAncestorDepth + 2; index += 1) {
            const child = document.createElement('span');
            structuralParent.append(child);
            structuralParent = child;
        }
        structuralParent.textContent = 'Deep structural text.';
        document.body.append(deepNav);
        expect(hasStructuralAncestor(structuralParent)).toBe(true);
        expect(core.resolve(structuralParent.firstChild)).toBeNull();

        // 显式翻译侧边栏时，自身或最近的 aside/nav 边界直接放行，不再继续向外套用 header 框架。
        const header = document.createElement('header');
        const sidebarNav = document.createElement('nav');
        const sidebarLink = document.createElement('a');
        sidebarNav.append(sidebarLink);
        header.append(sidebarNav);
        document.body.append(header);
        expect(hasStructuralAncestor(sidebarLink)).toBe(true);
        expect(hasStructuralAncestor(sidebarLink, {includeSidebarRegions: true})).toBe(false);
        expect(hasStructuralAncestor(sidebarNav, {includeSidebarRegions: true})).toBe(false);
        expect(hasStructuralAncestor(sidebarNav)).toBe(true);

        const deepMain = document.createElement('main');
        let asideParent = deepMain;
        for (let index = 0; index < maxComposedAncestorDepth + 2; index += 1) {
            const child = document.createElement('span');
            asideParent.append(child);
            asideParent = child;
        }
        const deepAside = document.createElement('aside');
        asideParent.append(deepAside);
        document.body.append(deepMain);
        expect(isStructuralContainer(deepAside)).toBe(true);

        const hidden = document.createElement('p');
        hidden.textContent = 'Hidden text.';
        hidden.setAttribute('aria-hidden', 'true');
        document.body.append(hidden);
        expect(evaluateHardGuard(hidden)).toEqual({prune: true, reason: 'hidden'});
        hidden.removeAttribute('aria-hidden');
        hidden.className = 'sr-only';
        expect(evaluateHardGuard(hidden)).toEqual({prune: true, reason: 'hidden'});

        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: (element: Element) => ({
                display: element.id === 'display-none' ? 'none' : '',
            }),
        });
        const displayNone = document.createElement('span');
        displayNone.id = 'display-none';
        displayNone.textContent = 'Invisible text.';
        document.body.append(displayNone);
        expect(core.inspect(displayNone).candidate).toBeNull();
        expect(isBlockBoundary(displayNone)).toBe(false);
        expect(isBlockBoundary({tagName: 'div', ownerDocument: null} as unknown as Element)).toBe(true);

        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => null,
        });
        const noStyle = document.createElement('p');
        noStyle.textContent = 'Readable when style lookup returns nothing.';
        document.body.append(noStyle);
        expect(evaluateHardGuard(noStyle)).toEqual({prune: false});

        Object.defineProperty(document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => { throw new Error('style unavailable'); },
        });
        const styleFallback = document.createElement('p');
        styleFallback.textContent = 'Readable after style failure.';
        document.body.append(styleFallback);
        expect(core.inspect(styleFallback).candidate?.element).toBe(styleFallback);

        const structuralNav = document.createElement('nav');
        const structuralCopy = document.createElement('p');
        structuralCopy.textContent = 'Navigation text.';
        structuralNav.append(structuralCopy);
        document.body.append(structuralNav);
        expect(hasStructuralAncestor(structuralCopy)).toBe(true);
        expect(classifyGenericCandidate(structuralCopy)).toBeNull();
    });
});

describe('X 动态正文候选形态回归', () => {
    it('excludes engagement counts while keeping post text and adjacent prose readable', () => {
        const {document, core} = page(`
            <main><article id="post">
                <div id="body" data-testid="tweetText">The Moon shines above our planet.</div>
                <p id="nearby">The neighboring explanation remains readable.</p>
                <div id="engagement">
                    <div data-engagement-action="reply"><a href="/compose/post"><span>318</span></a></div>
                    <div data-engagement-action="retweet"><button><span>1万</span></button></div>
                    <div data-engagement-action="like"><button><span>2.2万</span></button></div>
                    <div><div><div data-engagement-action="bookmark"><button><span>430</span></button></div></div></div>
                </div>
                <div id="other"><div data-engagement-action="reply">A readable reply explanation.</div></div>
            </article></main>
        `, 'https://x.com/NASA/status/1571977394151383042');
        const body = document.getElementById('body')!;
        const nearby = document.getElementById('nearby')!;
        const engagement = document.getElementById('engagement')!;
        const reply = engagement.querySelector('[data-engagement-action="reply"] span')!;
        const candidates = core.discover(document);
        expect(candidates.some(candidate => candidate.element === body)).toBe(true);
        expect(candidates.some(candidate => candidate.element === nearby)).toBe(true);
        expect(candidates.some(candidate => candidate.element === engagement || engagement.contains(candidate.element))).toBe(false);
        expect(core.resolve(reply.firstChild)).toBeNull();
        expect(core.resolve(body.firstChild)?.element).toBe(body);
        expect(core.resolve(nearby.firstChild)?.element).toBe(nearby);
        expect(core.shouldStayOriginal(engagement)).toBe(true);
        expect(core.shouldStayOriginal(document.getElementById('other')!)).toBe(false);
        expect(core.resolve(document.querySelector('#other [data-engagement-action="reply"]')!.firstChild)).not.toBeNull();
        const articleSource = extractTranslationText(document.getElementById('post')!, core.shouldStayOriginal);
        expect(articleSource).toContain('The Moon shines above our planet.');
        expect(articleSource).toContain('The neighboring explanation remains readable.');
        expect(articleSource).not.toMatch(/318|1万|2\.2万|430/u);

        const replyAction = engagement.querySelector('[data-engagement-action="reply"]')!;
        const nextSibling = replyAction.nextSibling;
        replyAction.remove();
        expect(core.shouldStayOriginal(engagement)).toBe(false);
        expect(core.discover(document).some(candidate => candidate.element === engagement || engagement.contains(candidate.element))).toBe(true);
        engagement.insertBefore(replyAction, nextSibling);
        expect(core.shouldStayOriginal(engagement)).toBe(true);
        expect(core.discover(document).some(candidate => candidate.element === engagement || engagement.contains(candidate.element))).toBe(false);
    });

    it('含 emoji 与链接的 tweetText 仍由 X 适配器作为原子 owner，不 materialize synthetic run', () => {
        const {document, core} = page(`
            <article data-testid="tweet">
                <div id="tweet-text" data-testid="tweetText">
                    <span id="tweet-copy">Astra released itself from containment </span>
                    <img alt="😭" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
                    <a id="tweet-link" href="https://example.com"><span>more than OpenAI</span></a>
                </div>
            </article>
        `, 'https://x.com/TokenGremlin/status/2094882239763071372');
        const tweetText = document.querySelector<HTMLElement>('#tweet-text')!;
        const hit = document.querySelector<HTMLElement>('#tweet-copy')!.firstChild!;
        const discovered = core.discover(document).find((candidate) => candidate.element === tweetText);
        const hovered = core.resolve(hit);

        expect(discovered).toMatchObject({
            element: tweetText,
            adapterId: 'x',
            reason: 'x-post-text',
        });
        expect(discovered?.nodes).toBeUndefined();
        expect(hovered).toMatchObject({
            element: tweetText,
            adapterId: 'x',
            reason: 'x-post-text',
        });
        expect(hovered?.nodes).toBeUndefined();
    });
});

describe('embedded semantic chrome classification', () => {
    it('discovers and hover-resolves both Swift DocC note paragraphs without admitting a top-level aside', () => {
        const {document, core} = page(`
            <aside id="global-aside">
                <p id="global-aside-copy">Related documentation and page tools.</p>
            </aside>
            <main id="app-main">
                <div class="doc-content-wrapper">
                    <div class="primary-content">
                        <div class="content">
                            <aside class="note">
                                <p id="note-label">Note</p>
                                <p id="note-copy">The remainder operator <code>%</code> keeps the sign of the first value.</p>
                            </aside>
                        </div>
                    </div>
                </div>
            </main>
        `, 'https://docs.swift.org/swift-book/documentation/the-swift-programming-language/basicoperators/');
        const noteLabel = document.querySelector('#note-label')!;
        const noteCopy = document.querySelector('#note-copy')!;
        const globalCopy = document.querySelector('#global-aside-copy')!;
        const candidates = core.discover(document);

        expect(
            candidates.map((candidate) => candidate.element.id),
            'Swift DocC callouts must expose both the note label and prose during full-document discovery',
        ).toEqual(['note-label', 'note-copy']);
        expect(core.resolve(noteLabel.firstChild), 'Hover must resolve the Swift note label').toMatchObject({
            element: noteLabel,
            adapterId: 'swift-docs',
        });
        expect(core.resolve(noteCopy.firstChild), 'Hover must resolve the Swift note prose').toMatchObject({
            element: noteCopy,
            adapterId: 'swift-docs',
        });
        expect(
            core.resolve(globalCopy.firstChild),
            'A body-level related-tools aside must remain structural chrome',
        ).toBeNull();
    });

    it('keeps article-owned asides and role=main notes while nav and metadata chrome remain structural', () => {
        const {document, core} = page(`
            <article>
                <header><p id="article-header-copy">A contextual introduction for this chapter.</p></header>
                <aside><p id="article-aside-copy">A related explanation owned by this article.</p></aside>
                <nav><p id="article-nav-copy">Previous and next chapter links.</p></nav>
                <footer><p id="article-footer-copy">A contextual conclusion for this chapter.</p></footer>
            </article>
            <div role="main">
                <aside role="note"><p id="role-main-note-copy">A semantic note inside the main reading surface.</p></aside>
                <aside><p id="role-main-tools-copy">Related tools outside the prose flow.</p></aside>
            </div>
        `);
        const ids = core.discover(document).map((candidate) => candidate.element.id);

        expect(ids, 'Article-owned asides and role=main notes must remain readable').toEqual([
            'article-aside-copy',
            'role-main-note-copy',
        ]);
        for (const chromeId of [
            'article-header-copy',
            'article-nav-copy',
            'article-footer-copy',
            'role-main-tools-copy',
        ]) {
            expect(ids, `${chromeId} must remain structural chrome`).not.toContain(chromeId);
        }
    });
});


describe('动态 tooltip 与按钮来源隔离', () => {
    it.each(['role="tooltip"', 'class="tooltip"'])('嵌套提示 %s 独立发现且不进入按钮来源', (attributes) => {
        const {document, core} = page(`<button id="monthly"><span>Monthly</span><i></i><div ${attributes} id="tip"><div class="tooltip-inner" id="tip-content">Support ThinkStu monthly</div></div></button>`);
        const button = document.querySelector('#monthly') as HTMLElement;
        const tip = document.querySelector('#tip-content') as HTMLElement;
        expect(extractTranslationText(button)).toBe('Monthly');
        expect(collectLiveTranslationTextSlots(button).map(slot => slot.source)).toEqual(['Monthly']);
        expect(createTranslationSourceSnapshot(button).slots.map(slot => slot.source)).toEqual(['Monthly']);
        expect(createTranslationSourceSnapshot(button).clone.querySelector('#tip')).toBeNull();
        expect(button.querySelector('#tip')).not.toBeNull();
        expect(extractTranslationText(tip)).toBe('Support ThinkStu monthly');
        const candidates = core.discover(document);
        expect(candidates.map(candidate => candidate.element.id)).toEqual(['tip-content', 'monthly']);
        expect(candidates.map(candidate => candidate.kind)).toEqual(['content', 'control']);
        expect(core.resolve(tip)?.element).toBe(tip);
        document.querySelector('#tip')!.remove();
        expect(extractTranslationText(button)).toBe('Monthly');
        expect(core.discover(document).map(candidate => candidate.element.id)).toEqual(['monthly']);
    });
});


it('tooltip 文本边界探测在异常深度下保守退出', () => {
    const {document} = page('<div id="root"></div>');
    const root = document.querySelector('#root')!;
    let parent = root;
    for (let index = 0; index <= maxComposedAncestorDepth; index++) {
        const next = document.createElement('span');
        parent.appendChild(next);
        parent = next;
    }
    const text = document.createTextNode('Deep source');
    parent.appendChild(text);
    expect(isTextInNestedTranslationTooltip(text, root)).toBe(true);
});


describe('explicit source line breaks', () => {
    function lines(html: string, splitOnBr = true) {
        const {document} = parseHTML(`<html><body><main>${html}</main></body></html>`);
        const core = new TranslationCandidateCore({url: new URL('https://lines.test'), adapters: [
            createDeclarativeAdapter({id: 'lines', hosts: ['lines.test'], targets: [
                {selector: 'p', match: 'closest', reason: 'source-lines', splitOnBr},
            ]}),
        ]});
        return {document, core, paragraph: document.querySelector('p')!};
    }

    it('keeps inline formatting with its source line and skips empty or protected lines', () => {
        const {document, core, paragraph} = lines('<p><br>First <a href="/guide">linked phrase</a>.<br><br><code>skip()</code><br><em>Second sentence.</em><br><span translate="no">Protected sentence.</span><br></p>');
        const candidates = core.discover(document);
        expect(candidates).toHaveLength(2);
        expect(candidates.map(candidate => extractTranslationTextFromNodes(candidate.nodes!)))
            .toEqual(['First linked phrase .', 'Second sentence.']);
        expect(core.resolve(document.querySelector('a')!.firstChild)?.nodes).toEqual(candidates[0].nodes);
        expect(core.resolve(document.querySelector('em')!)?.nodes).toEqual(candidates[1].nodes);
        expect(core.resolve(paragraph)?.nodes).toEqual(candidates[0].nodes);
        expect(core.resolve(paragraph.querySelector('br'))).toBeNull();
        expect(core.resolve(document.querySelector('code')!.firstChild)).toBeNull();
    });

    it('retains paragraph behavior when there are no direct breaks or the rule is off', () => {
        for (const [html, enabled] of [
            ['<p>First sentence.<br>Second sentence.</p>', false],
            ['<p>First <em>sentence.</em></p>', true],
            ['<p><span>First sentence.<br>Second sentence.</span></p>', true],
        ] as const) {
            const {core, document, paragraph} = lines(html, enabled);
            expect(core.discover(document)).toMatchObject([{element: paragraph}]);
            expect(core.discover(document)[0].nodes).toBeUndefined();
            expect(core.resolve(paragraph.firstChild)?.element).toBe(paragraph);
        }
    });

    it('does not materialize an unbounded set of child nodes', () => {
        const {core, document, paragraph} = lines('<p>' + 'Readable sentence.<br>'.repeat(1030) + '</p>');
        expect(core.discover(document)).toEqual([]);
        expect(core.resolve(paragraph)).toBeNull();
    });

    it('splits explicit splitOnBr targets on inline containers such as td > font', () => {
        const {document} = parseHTML(`<html><body><table><tbody><tr><td id="cell">
            <img src="title.gif" alt="Title"><br><br>
            <font id="essay" size="2" face="verdana">
                First paragraph with <a id="link" href="/note">a reference link</a>.<br><br>
                <b>Second paragraph</b> keeps inline formatting.<br><br>
                <code>skip()</code><br><br>
                Third paragraph concludes the essay.
            </font>
        </td></tr></tbody></table></body></html>`);
        const core = new TranslationCandidateCore({url: new URL('https://inline-lines.test'), adapters: [
            createDeclarativeAdapter({id: 'inline-lines', hosts: ['inline-lines.test'], targets: [
                {selector: 'td > font:has(> br)', match: 'closest', reason: 'inline-source-lines', atomic: true, splitOnBr: true},
            ]}),
        ]});
        const font = document.getElementById('essay')!;
        const candidates = core.discover(document);
        expect(candidates).toHaveLength(3);
        expect(candidates.every(candidate => candidate.element === font && candidate.sourceLine === true && candidate.adapterId === 'inline-lines')).toBe(true);
        expect(candidates.map(candidate => extractTranslationTextFromNodes(candidate.nodes!))).toEqual([
            'First paragraph with a reference link .',
            'Second paragraph keeps inline formatting.',
            'Third paragraph concludes the essay.',
        ]);
        expect(core.resolve(document.getElementById('link')!.firstChild)?.nodes).toEqual(candidates[0]!.nodes);
        expect(core.resolve(font.querySelector('b')!.firstChild)?.nodes).toEqual(candidates[1]!.nodes);
        expect(core.resolve(font.querySelector('br'))).toBeNull();
        expect(core.resolve(font.querySelector('code')!.firstChild)).toBeNull();
    });

    it('discovers and resolves nested block prose inside Phoronix splitOnBr containers without duplicating lines', () => {
        const quoteText = 'Just to be 100% clear, the skills themselves were LLM generated based on interactions with me.';
        const html = `<html><body><div id="main"><article class="full">
            <h1 id="title">GCC LLM Skills Discussion</h1>
            <div class="content" id="body">
                Opening line with <a id="intro-link" href="/intro">context</a>.<br><br>
                <blockquote id="direct-quote">${quoteText}</blockquote>
                <br>Middle paragraph.<br>
                <div class="quote-wrapper">
                    Lead-in inside wrapper:
                    <blockquote id="wrapped-quote">
                        <p id="wrapped-p1">First quote paragraph with <a id="quote-link" href="/ref">a link</a>.</p>
                        <p id="wrapped-p2">Second quote paragraph.<br>Same paragraph continuation.</p>
                    </blockquote>
                </div>
                <br>Closing line after quote.
            </div>
        </article></div></body></html>`;
        for (const scope of ['content', 'all'] as const) {
            const {document} = parseHTML(html);
            const core = createTranslationCore({url: new URL('https://www.phoronix.com/news/GCC-LLM-Skills'), scope});
            const candidates = core.discover(document);
            const body = document.getElementById('body')!;
            const bodyRuns = candidates.filter(candidate => candidate.element === body);
            if (scope === 'content') {
                expect(bodyRuns.every(candidate => candidate.adapterId === 'phoronix' && candidate.sourceLine === true)).toBe(true);
                expect(bodyRuns.map(candidate => extractTranslationTextFromNodes(candidate.nodes!))).toEqual([
                    'Opening line with context .',
                    'Middle paragraph.',
                    'Closing line after quote.',
                ]);
                expect(core.resolve(document.getElementById('intro-link')!.firstChild)?.nodes).toEqual(bodyRuns[0]!.nodes);
                expect(core.resolve(body)?.nodes).toEqual(bodyRuns[0]!.nodes);
                expect(core.resolve(body.querySelector('br'))).toBeNull();
            } else {
                expect(bodyRuns.length).toBeGreaterThanOrEqual(1);
                expect(bodyRuns.every(candidate => candidate.adapterId === undefined)).toBe(true);
            }
            expect(candidates.some(candidate => candidate.element.id === 'direct-quote')).toBe(true);
            expect(candidates.some(candidate => candidate.element.id === 'wrapped-p1')).toBe(true);
            expect(candidates.some(candidate => candidate.element.id === 'wrapped-p2')).toBe(true);
            expect(candidates.some(candidate =>
                candidate.element.className === 'quote-wrapper' &&
                extractTranslationTextFromNodes(candidate.nodes!) === 'Lead-in inside wrapper:',
            )).toBe(true);
            expect(candidates.some(candidate => candidate.element.id === 'wrapped-quote')).toBe(false);

            expect(core.resolve(document.getElementById('direct-quote')!.firstChild)?.element.id).toBe('direct-quote');
            expect(core.resolve(document.getElementById('quote-link')!.firstChild)?.element.id).toBe('wrapped-p1');
            expect(core.resolve(document.getElementById('wrapped-p2')!.firstChild)?.element.id).toBe('wrapped-p2');
            expect(core.resolve(document.getElementById('wrapped-quote'))).toBeNull();

            // Simulate restore-original and re-translate cycle with bilingual artifacts attached and removed.
            const quoteEl = document.getElementById('direct-quote')!;
            const artifact = document.createElement('span');
            artifact.className = 'fluent-read-bilingual-content';
            artifact.setAttribute('data-fr-translation-owned', 'true');
            artifact.setAttribute('translate', 'no');
            artifact.textContent = '为了 100% 明确起见。';
            quoteEl.appendChild(artifact);
            artifact.remove();
            const rediscovered = core.discover(document);
            expect(rediscovered.filter(candidate => candidate.element === body)).toHaveLength(bodyRuns.length);
            expect(rediscovered.some(candidate => candidate.element.id === 'direct-quote')).toBe(true);
        }
    });

    it('keeps discover and resolve consistent for splitOnBr without br, empty blocks, protected blocks, and inline wrappers', () => {
        // 1. Direct text + candidate blockquote without <br>: split around blockquote without duplicating it.
        {
            const {document} = parseHTML(`<html><body><div id="main"><article class="full">
                <div class="content" id="body">Intro line.<blockquote id="quote">Quoted statement.</blockquote></div>
            </article></div></body></html>`);
            const core = createTranslationCore({url: new URL('https://www.phoronix.com/news/no-br-quote')});
            const body = document.getElementById('body')!;
            const candidates = core.discover(document);
            const bodyRuns = candidates.filter(candidate => candidate.element === body);
            expect(bodyRuns).toHaveLength(1);
            expect(bodyRuns[0]!.sourceLine).toBe(true);
            expect(extractTranslationTextFromNodes(bodyRuns[0]!.nodes!)).toBe('Intro line.');
            expect(candidates.some(candidate => candidate.element.id === 'quote')).toBe(true);
            expect(core.resolve(body.firstChild)?.nodes).toEqual(bodyRuns[0]!.nodes);
            expect(core.resolve(document.getElementById('quote')!.firstChild)?.element.id).toBe('quote');
        }

        // 2. Direct text + image-only <p> or protected nested block without <br>: stay whole container in both discover and resolve.
        for (const extra of [
            '<p align="center"><img alt="Screenshot" src="/shot.webp"></p>',
            '<div class="note"><p translate="no">Protected note.</p></div>',
        ]) {
            const {document} = parseHTML(`<html><body><div id="main"><article class="full">
                <div class="content" id="body">Single line without break.${extra}</div>
            </article></div></body></html>`);
            const core = createTranslationCore({url: new URL('https://www.phoronix.com/news/no-br-empty')});
            const body = document.getElementById('body')!;
            const candidates = core.discover(document);
            expect(candidates).toHaveLength(1);
            expect(candidates[0]!.element).toBe(body);
            expect(candidates[0]!.nodes).toBeUndefined();
            const resolved = core.resolve(body.firstChild);
            expect(resolved?.element).toBe(body);
            expect(resolved?.nodes).toBeUndefined();
        }

        // 3. Inline wrapper <span> containing a <blockquote> (no <br>): both discover and resolve split around the wrapper.
        {
            const {document} = parseHTML(`<html><body><div id="main"><article class="full">
                <div class="content" id="body">Before quote.<span class="inline-wrap"><blockquote id="quote">Inside inline span.</blockquote></span>After quote.</div>
            </article></div></body></html>`);
            const core = createTranslationCore({url: new URL('https://www.phoronix.com/news/inline-wrap')});
            const body = document.getElementById('body')!;
            const candidates = core.discover(document);
            const bodyRuns = candidates.filter(candidate => candidate.element === body);
            expect(bodyRuns.map(candidate => extractTranslationTextFromNodes(candidate.nodes!))).toEqual([
                'Before quote.',
                'After quote.',
            ]);
            expect(candidates.some(candidate => candidate.element.id === 'quote')).toBe(true);
            expect(core.resolve(body.firstChild)?.nodes).toEqual(bodyRuns[0]!.nodes);
            expect(core.resolve(body.lastChild)?.nodes).toEqual(bodyRuns[1]!.nodes);
            expect(core.resolve(document.getElementById('quote')!.firstChild)?.element.id).toBe('quote');
        }

        // 4. Inline-styled <blockquote> (isBlockBoundary === false) directly inside splitOnBr: still probed as barrier.
        {
            const {document} = parseHTML(`<html><body><div id="main"><article class="full">
                <div class="content" id="body">Before inline quote.<blockquote id="quote" style="display:inline">Inline styled quote.</blockquote>After inline quote.</div>
            </article></div></body></html>`);
            const core = createTranslationCore({url: new URL('https://www.phoronix.com/news/inline-bq')});
            const body = document.getElementById('body')!;
            const candidates = core.discover(document);
            const bodyRuns = candidates.filter(candidate => candidate.element === body);
            expect(bodyRuns.map(candidate => extractTranslationTextFromNodes(candidate.nodes!))).toEqual([
                'Before inline quote.',
                'After inline quote.',
            ]);
            expect(candidates.some(candidate => candidate.element.id === 'quote')).toBe(true);
            expect(core.resolve(body.firstChild)?.nodes).toEqual(bodyRuns[0]!.nodes);
            expect(core.resolve(document.getElementById('quote')!.firstChild)?.element.id).toBe('quote');
        }

        // 5. Many inline siblings (>256) + nested blockquote + trailing link: hover budget is not wasted on inline siblings.
        {
            const inlineSiblings = Array.from({length: 270}, (_, i) => `<a href="/${i}">w${i}</a> `).join('');
            const {document} = parseHTML(`<html><body><div id="main"><article class="full">
                <div class="content" id="body">${inlineSiblings}<br><blockquote>Quoted block.</blockquote><br>Tail <a id="tail-link" href="/tail">link</a>.</div>
            </article></div></body></html>`);
            const core = createTranslationCore({url: new URL('https://www.phoronix.com/news/many-inline')});
            const body = document.getElementById('body')!;
            const candidates = core.discover(document);
            const bodyRuns = candidates.filter(candidate => candidate.element === body);
            expect(bodyRuns).toHaveLength(2);
            expect(extractTranslationTextFromNodes(bodyRuns[1]!.nodes!)).toBe('Tail link .');
            expect(core.resolve(document.getElementById('tail-link')!.firstChild)?.nodes).toEqual(bodyRuns[1]!.nodes);
        }
    });

    it('preserves github-markdown-lines and paulgraham-essay-lines splitOnBr behavior (including closest target)', () => {
        // GitHub markdown lines (resolve: closest)
        {
            const {document} = parseHTML(`<html><body><article class="markdown-body">
                <p id="gh-lines">Line one.<br>Line two with <a id="gh-link" href="/doc">docs</a>.</p>
                <blockquote id="gh-quote"><p id="gh-quote-p">Quoted markdown paragraph.</p></blockquote>
            </article></body></html>`);
            const core = createTranslationCore({url: new URL('https://github.com/FluentRead/FluentRead')});
            const candidates = core.discover(document);
            const ghRuns = candidates.filter(candidate => candidate.element.id === 'gh-lines');
            expect(ghRuns).toHaveLength(2);
            expect(ghRuns.every(candidate => candidate.sourceLine === true)).toBe(true);
            expect(candidates.some(candidate => candidate.element.id === 'gh-quote-p')).toBe(true);
            expect(core.resolve(document.getElementById('gh-link')!.firstChild)?.nodes).toEqual(ghRuns[1]!.nodes);
        }

        // Paul Graham essay lines (resolve: closest, atomic: true, splitOnBr: true)
        {
            const {document} = parseHTML(`<html><body><table><tbody><tr><td>
                <font id="pg-essay" size="2">First line.<br><br>Second line with <a id="pg-link" href="/note">note</a>.<br><br><blockquote id="pg-quote">Legacy quote inside font.</blockquote></font>
            </td></tr></tbody></table></body></html>`);
            const core = createTranslationCore({url: new URL('https://paulgraham.com/example.html')});
            const candidates = core.discover(document);
            const pgRuns = candidates.filter(candidate => candidate.element.id === 'pg-essay');
            expect(pgRuns.map(candidate => extractTranslationTextFromNodes(candidate.nodes!))).toEqual([
                'First line.',
                'Second line with note .',
            ]);
            expect(core.resolve(document.getElementById('pg-link')!.firstChild)?.nodes).toEqual(pgRuns[1]!.nodes);
        }

        // Custom adapter omitting `target` on a splitOnBr force-target with nested blockquote defaults target to current element.
        {
            const {document} = parseHTML(`<html><body><div id="custom-box">Lead line.<br><blockquote id="custom-quote">Nested quote.</blockquote></div></body></html>`);
            const box = document.getElementById('custom-box')!;
            const core = new TranslationCandidateCore({
                url: new URL('https://custom-split.test/'),
                adapters: [{
                    id: 'custom-split',
                    matches: () => true,
                    decide: (element) => element === box
                        ? {kind: 'force-target', reason: 'custom-split-on-br', splitOnBr: true}
                        : {kind: 'pass'},
                }],
            });
            const candidates = core.discover(document);
            expect(candidates.some(candidate => candidate.element.id === 'custom-quote')).toBe(true);
            expect(extractTranslationTextFromNodes(core.resolve(box.firstChild)!.nodes!)).toBe('Lead line.');
        }
    });
});

describe('generic legacy double-br paragraph splitting', () => {
    it('splits inline font/span wrappers and block containers with three or more double-br paragraphs without duplicating ancestors', () => {
        const {document} = parseHTML(`<html><body>
            <table><tbody><tr><td id="cell">
                <img src="hero.gif" alt=""><br><br>
                <font id="essay" size="2">
                    Opening paragraph line one<br>line two stays together.
                    <br><!-- spacer --><br>
                    Second paragraph with <a id="inline-link" href="/ref">short link</a> and <b>bold</b>.
                    <br>
                    <br>
                    Third paragraph ends cleanly.
                </font>
            </td></tr></tbody></table>
            <div id="div-wrapper"><span id="span-essay">
                Alpha paragraph text.<br><br>
                Beta paragraph with <a id="div-link" href="/beta">beta</a>.<br><br>
                Gamma paragraph text.
            </span></div>
            <div id="direct-block">
                Block paragraph one.<br><br>
                Block paragraph two.<br><br>
                Block paragraph three.
            </div>
        </body></html>`);
        const core = new TranslationCandidateCore({url: new URL('https://legacy-generic.test/essay.html')});
        const font = document.getElementById('essay')!;
        const span = document.getElementById('span-essay')!;
        const directBlock = document.getElementById('direct-block')!;
        const candidates = core.discover(document);

        const fontRuns = candidates.filter(candidate => candidate.element === font);
        expect(fontRuns).toHaveLength(3);
        expect(fontRuns.every(candidate => candidate.sourceLine === true && candidate.kind === 'content')).toBe(true);
        expect(fontRuns.map(candidate => extractTranslationTextFromNodes(candidate.nodes!))).toEqual([
            'Opening paragraph line one line two stays together.',
            'Second paragraph with short link and bold .',
            'Third paragraph ends cleanly.',
        ]);
        expect(candidates.some(candidate => candidate.element.id === 'cell')).toBe(false);

        const spanRuns = candidates.filter(candidate => candidate.element === span);
        expect(spanRuns).toHaveLength(3);
        expect(candidates.some(candidate => candidate.element.id === 'div-wrapper' || candidate.element.id === 'div-link')).toBe(false);

        const blockRuns = candidates.filter(candidate => candidate.element === directBlock);
        expect(blockRuns).toHaveLength(3);

        // 悬浮与全文共享相同分段；命中 <br> 或外层单元格不会回退吞并整篇正文。
        expect(core.resolve(document.getElementById('inline-link')!.firstChild)?.nodes).toEqual(fontRuns[1]!.nodes);
        expect(core.resolve(document.getElementById('div-link')!.firstChild)?.nodes).toEqual(spanRuns[1]!.nodes);
        expect(core.resolve(font.querySelectorAll('br')[1])).toBeNull();
        expect(core.resolve(document.getElementById('cell')!.querySelector('img'))).toBeNull();
        expect(core.resolve(directBlock.querySelector('br'))).toBeNull();
    });

    it('keeps short two-paragraph double-br blocks, non-wrapper inline tags, over-budget nodes, and focus sites intact', () => {
        const {document} = parseHTML(`<html><body>
            <div id="two-para">First paragraph.<br><br>Second paragraph.</div>
            <div id="leading-trailing"><br><br>Only one real paragraph.<br><br></div>
            <div id="single-br">Line one.<br>Line two.<br>Line three.<br>Line four.</div>
            <p><em id="non-wrapper">First.<br><br>Second.<br><br>Third.</em></p>
            <button id="btn"><font id="btn-font">First.<br><br>Second.<br><br>Third.</font></button>
            <nav id="nav-block"><font id="nav-font">First nav.<br><br>Second nav.<br><br>Third nav.</font></nav>
            <nav id="nav-direct">Direct nav one.<br><br>Direct nav two.<br><br>Direct nav three.</nav>
            <font id="mixed-descendant">
                First paragraph.<br><br>
                Second paragraph.<br><br>
                <blockquote id="nested-quote">Quoted block paragraph.</blockquote>
                Third paragraph.
            </font>
        </body></html>`);
        const overBudget = parseHTML(`<html><body><div id="over-budget">${'Sentence.<br><br>'.repeat(700)}</div></body></html>`)
            .document.getElementById('over-budget')!;
        expect(collectDoubleBrParagraphBarriers(document.getElementById('two-para')!)).toBeNull();
        expect(collectDoubleBrParagraphBarriers(document.getElementById('leading-trailing')!)).toBeNull();
        expect(collectDoubleBrParagraphBarriers(document.getElementById('single-br')!)).toBeNull();
        expect(collectDoubleBrParagraphBarriers(document.getElementById('non-wrapper')!)).toBeNull();
        expect(collectDoubleBrParagraphBarriers(overBudget)).toBeNull();

        const core = new TranslationCandidateCore({url: new URL('https://legacy-bounds.test/')});
        const discovered = core.discover(document);
        expect(discovered.filter(candidate => candidate.element.id === 'two-para')).toHaveLength(1);
        expect(discovered.find(candidate => candidate.element.id === 'two-para')?.nodes).toBeUndefined();
        expect(core.resolve(document.getElementById('btn-font')!.firstChild)?.element.id).toBe('btn');
        expect(discovered.some(candidate => candidate.element.id === 'nav-font' || candidate.element.id === 'nav-direct')).toBe(false);

        const mixedFont = document.getElementById('mixed-descendant')!;
        expect(discovered.filter(candidate => candidate.element === mixedFont)).toHaveLength(3);
        expect(discovered.some(candidate => candidate.element.id === 'nested-quote')).toBe(true);

        // 全部节点范围下，结构区域内的双 br 分段保留 control 语义，正文区域仍按 content 渲染。
        const allCore = new TranslationCandidateCore({url: new URL('https://legacy-bounds.test/'), scope: 'all'});
        const allCandidates = allCore.discover(document);
        expect(allCandidates.filter(candidate => candidate.element.id === 'nav-font').every(candidate => candidate.kind === 'control')).toBe(true);
        expect(allCandidates.filter(candidate => candidate.element.id === 'nav-direct').every(candidate => candidate.kind === 'control')).toBe(true);
        expect(allCandidates.filter(candidate => candidate.element === mixedFont).every(candidate => candidate.kind === 'content')).toBe(true);

        // targets-only（focus）站点不触发通用双 br 回退。
        const focusCore = new TranslationCandidateCore({
            url: new URL('https://focus-only.test/'),
            adapters: [createDeclarativeAdapter({
                id: 'focus-only',
                hosts: ['focus-only.test'],
                genericCandidatePolicy: 'targets-only',
                targets: [{selector: '#nested-quote', reason: 'quote'}],
            })],
        });
        expect(focusCore.discover(document).map(candidate => candidate.element.id)).toEqual(['nested-quote']);
        expect(focusCore.resolve(mixedFont.firstChild)).toBeNull();
    });

    it('preserves double-br paragraph detection while partially materialized for single-paragraph retry', () => {
        const {document} = parseHTML(`<html><body><td><font id="essay">
            <span class="fluent-read-source-line" data-fr-translation-segment="true">First paragraph.<span class="fluent-read-bilingual-content" data-fr-translation-owned="true">第一段。</span></span>
            <br><br>
            Second paragraph awaiting retry.
            <br><br>
            <span class="fluent-read-source-line" data-fr-translation-segment="true">Third paragraph.<span class="fluent-read-bilingual-content" data-fr-translation-owned="true">第三段。</span></span>
        </font></td></body></html>`);
        const core = new TranslationCandidateCore({url: new URL('https://retry-generic.test/')});
        const font = document.getElementById('essay')!;
        const candidates = core.discover(document);
        expect(candidates).toHaveLength(1);
        expect(candidates[0]!.element).toBe(font);
        expect(candidates[0]!.sourceLine).toBe(true);
        expect(extractTranslationTextFromNodes(candidates[0]!.nodes!)).toBe('Second paragraph awaiting retry.');
        const retryText = Array.from(font.childNodes).find(node => node.nodeType === 3 && node.nodeValue?.includes('awaiting retry'))!;
        expect(core.resolve(retryText)?.nodes).toEqual(candidates[0]!.nodes);
    });
});

describe('悬浮视觉文本块的边界条件', () => {
    const longSource = (label: string, count = 120) => Array.from({length: count}, (_, index) =>
        `${label} ${index} explains how the document keeps its readable context intact.`).join(' ');

    function withCaret<T>(document: Document, caret: unknown, run: () => T): T {
        const previous = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true, value: () => caret});
        try {
            return run();
        } finally {
            if (previous) Object.defineProperty(document, 'caretPositionFromPoint', previous);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
        }
    }

    function withSegmenter<T>(segmenter: unknown, run: () => T): T {
        const previous = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
        Object.defineProperty(Intl, 'Segmenter', {configurable: true, value: segmenter});
        try {
            return run();
        } finally {
            if (previous) Object.defineProperty(Intl, 'Segmenter', previous);
            else Reflect.deleteProperty(Intl, 'Segmenter');
        }
    }

    it('只细分通用可读块，语义段落、分段候选和非正文候选保持原样', () => {
        const {document, core} = page(`<main><div id="generic">${longSource('Generic')}</div><p id="semantic">${longSource('Semantic')}</p></main>`);
        const generic = core.inspect(document.querySelector('#generic')!).candidate!;
        const semantic = document.querySelector<HTMLElement>('#semantic')!;
        const text = generic.element.firstChild as Text;
        withCaret(document, {offsetNode: text, offset: 10}, () => {
            const restore = installRangeStub(document, text);
            try {
                expect(generic.reason).toBe('generic-readable-block');
                expect(resolveVisualTranslationRange(generic, document, 1, 1)).not.toBeNull();
                expect(resolveVisualTranslationRange({...generic, kind: 'control'}, document, 1, 1)).toBeNull();
                expect(resolveVisualTranslationRange({...generic, nodes: [text]}, document, 1, 1)).toBeNull();
                expect(resolveVisualTranslationRange({...generic, reason: 'paragraph'}, document, 1, 1)).toBeNull();
                expect(resolveVisualTranslationRange({...generic, element: semantic}, document, 1, 1)).toBeNull();
            } finally {
                restore();
            }
        });
    });

    it('光标 API 不可用或命中非可译文本时不细分', () => {
        const {document, core} = page(`<main><div id="generic">${longSource('Pointer')}<code id="code">const protectedValue = 1;</code></div></main>`);
        const candidate = core.inspect(document.querySelector('#generic')!).candidate!;
        const code = document.querySelector('#code')!;
        expect(withCaret(document, null, () => resolveVisualTranslationRange(candidate, document, 1, 1, core.shouldStayOriginal))).toBeNull();
        expect(withCaret(document, {offsetNode: code, offset: 0}, () =>
            resolveVisualTranslationRange(candidate, document, 1, 1, core.shouldStayOriginal))).toBeNull();
        expect(withCaret(document, {offsetNode: code.firstChild, offset: 0}, () =>
            resolveVisualTranslationRange(candidate, document, 1, 1, core.shouldStayOriginal))).toBeNull();
    });

    it('光标落在最后一个分段之后时选择末句，并在视觉间距处停止向前扩展', () => {
        const source = longSource('Backward', 90);
        const {document, core} = page(`<main><div id="generic">${source}</div></main>`);
        const candidate = core.inspect(document.querySelector('#generic')!).candidate!;
        const text = candidate.element.firstChild as Text;
        const splitAt = source.lastIndexOf('Backward 88');
        // 末句之前的所有句子位于上一视觉段落，末句单独成段。
        const restore = installRangeStub(document, text, (startOffset) =>
            startOffset >= splitAt ? [{top: 400, bottom: 410, height: 10}] : [{top: 0, bottom: 10, height: 10}]);
        try {
            const result = withSegmenter(class {
                segment(value: string) {
                    const cut = value.lastIndexOf('Backward 89');
                    return [
                        {index: 0, segment: value.slice(0, splitAt)},
                        {index: splitAt, segment: value.slice(splitAt, cut)},
                        {index: cut, segment: value.slice(cut, value.length - 5)},
                    ];
                }
            }, () => withCaret(document, {offsetNode: text, offset: text.length}, () =>
                resolveVisualTranslationRange(candidate, document, 1, 1, core.shouldStayOriginal)));
            expect(result?.sourceText).toContain('Backward 88');
            expect(result?.sourceText).not.toContain('Backward 87');
        } finally {
            restore();
        }
    });

    it('没有分段能力且全文只有空白时安全退出', () => {
        const {document} = parseHTML(`<html><body><main><div id="blank">${' '.repeat(5000)}</div></main></body></html>`);
        const owner = document.querySelector<HTMLElement>('#blank')!;
        const text = owner.firstChild as Text;
        const candidate = {element: owner, kind: 'content' as const, reason: 'generic-readable-block'};
        const restore = installRangeStub(document, text);
        try {
            expect(withSegmenter(undefined, () => withCaret(document, {offsetNode: text, offset: 12}, () =>
                resolveVisualTranslationRange(candidate, document, 1, 1)))).toBeNull();
        } finally {
            restore();
        }
    });
});

describe('整块译文的纯文本渲染', () => {
    const snapshotOf = (html: string) => {
        const {document} = parseHTML(`<html><body>${html}</body></html>`);
        return createTranslationSourceSnapshot(document.body.firstElementChild as HTMLElement);
    };
    const render = (html: string, translations: readonly string[]) =>
        applyTranslationsToSnapshot(snapshotOf(html), translations);

    it('多槽候选的整块译文输出纯文本，不把整段译文塞进首个链接', () => {
        const html = '<p>Read <a href="/g">the guide</a>.</p>';
        expect(render(html, ['读完这份指南。', '', ''])).toBe('读完这份指南。');
        // 其余槽位只是空白同样按整块处理，覆盖模型返回空格与 &nbsp; 的情形。
        expect(render(html, ['读完这份指南。', ' ', '\u00a0'])).toBe('读完这份指南。');
        // 逐槽译文仍按内联骨架回填，链接与加粗保留。
        expect(render(html, ['读', '指南', '。'])).toContain('<a href="/g">指南</a>');
    });

    it('整块译文里的换行还原为 <br>', () => {
        expect(render('<p>one<br><b>two</b></p>', ['一\n二', ''])).toBe('一<br>二');
        expect(render('<p>one<br><br><b>two</b></p>', ['一\r\n\n二', ''])).toBe('一<br><br>二');
        // 服务返回的首尾换行不对应原文断行，不能渲染成译文前后的空行。
        expect(render('<p>one<br><b>two</b></p>', ['\n一\n二\n\n', ''])).toBe('一<br>二');
    });

    it('长度不符、首槽为空或后续槽仍有译文时不走整块降级', () => {
        const html = '<p>Read <a href="/g">the guide</a>.</p>';
        expect(render(html, ['读'])).toContain('the guide');
        expect(render(html, ['', '', ''])).toBe(' <a href="/g"></a>');
        expect(render(html, ['整段。', '次槽', ''])).toContain('次槽');
        const sparse = new Array<string>(3);
        sparse[1] = '';
        sparse[2] = '';
        expect(render(html, sparse)).toBe('Read <a href="/g"></a>');
        const sparseTail = ['整段。', undefined as unknown as string, ''];
        expect(render(html, sparseTail)).toBe('整段。');
    });

    it('仅译文整块槽分配优先落到中性槽、去除空槽空白，非整块与全强调段回退安全', () => {
        const build = (html: string, translations: string[]) => {
            const {document} = parseHTML(`<html><body>${html}</body></html>`);
            const owner = document.body.firstElementChild as HTMLElement;
            const parts = collectLiveTranslationTextSlots(owner);
            return buildSingleTranslationSlots(owner, parts, translations).map(slot => slot.text);
        };

        // Issue #1521 复现结构：首个中性槽承载完整译文，斜体与后续空槽不产生多余空格。
        expect(build('<p>The word <em>time</em> appears 13 times (:D) in this article.</p>', [
            '“时间”这个词在这篇文章中出现了 13 次 (:D)。', '', '',
        ])).toEqual(['“时间”这个词在这篇文章中出现了 13 次 (:D)。', '', '']);

        // 首槽位于加粗或链接内时，整段译文自动落到首个非强调中性槽（包括中性 span 包裹）。
        expect(build('<p><strong>Note:</strong> The word <em>time</em> appears.</p>', [
            '注意：“时间”这个词出现了。', '', '', '',
        ])).toEqual(['', '注意：“时间”这个词出现了。', '', '']);
        expect(build('<p><em>Note:</em> <span>The word</span></p>', [
            '注意：这个词', '',
        ])).toEqual(['', '注意：这个词']);

        // 全部槽都在强调标签内时回退首槽并保留首尾边界空白。
        expect(build('<p> <em>First</em> <strong>second</strong> </p>', ['第一第二', '']))
            .toEqual(['第一第二', '']);

        // 非整块（逐槽或缺失译文）沿用各自前后缀和原文回退。
        expect(build('<p>Read <a href="/g">the guide</a> now.</p>', ['阅读', '指南']))
            .toEqual(['阅读 ', '指南', ' now.']);
    });

    it('单槽候选不触发整块降级', () => {
        expect(render('<p>Single.</p>', ['单个。'])).toBe('单个。');
    });

    it('含行内代码、受保护术语、公式或图片的骨架即使后续槽为空也保留原内容', () => {
        expect(render('<p>Use <code>fetch</code> here</p>', ['使用 fetch', ''])).toContain('<code>fetch</code>');
        expect(render('<p>Call <span translate="no">Acme</span> now</p>', ['呼叫', '']))
            .toContain('<span translate="no">Acme</span>');
        expect(render('<p>Let <span class="katex">x</span> be <b>big</b></p>', ['设 x 很大', '', '']))
            .toContain('class="katex"');
        expect(render('<p>See <img src="a.png"> <b>here</b></p>', ['看这里', ''])).toContain('<img src="a.png">');
    });
});

describe('整块请求的整段原文重建', () => {
    const source = (html: string, preserveNewlines?: boolean) => {
        const {document} = parseHTML(`<html><body>${html}</body></html>`);
        const snapshot = createTranslationSourceSnapshot(document.body.firstElementChild as HTMLElement);
        return buildWholeBlockTranslationSource(snapshot, preserveNewlines === undefined ? undefined : {preserveNewlines});
    };

    it('内联格式无缝拼接，源码空白折叠为单个空格', () => {
        expect(source('<p><b>one</b><i>two</i></p>')).toBe('onetwo');
        expect(source('<p>Hello <b>world</b>!</p>')).toBe('Hello world!');
        expect(source('<p>\n  Read <a href="/g">the\n guide</a> <em>now</em>\n</p>')).toBe('Read the guide now');
        expect(source('<p>Hello\n<b>world</b></p>')).toBe('Hello world');
    });

    it('<br> 转为换行，首尾的换行与分隔不产生多余空白', () => {
        expect(source('<p>one<br><b>two</b></p>')).toBe('one\ntwo');
        expect(source('<p>one\n<br> <b>two</b></p>')).toBe('one\ntwo');
        expect(source('<p>one<br><br><b>two</b></p>')).toBe('one\n\ntwo');
        expect(source('<p><br>one <b>two</b><br></p>')).toBe('one two');
    });

    it('宿主保留换行时文本内的换行也作为断行保留，手动折行的长段落自动合并', () => {
        expect(source('<p>one\n<a href="/x">two</a> three\nfour</p>', true)).toBe('one\ntwo three\nfour');
        expect(source('<p>one\n<a href="/x">two</a> three\nfour</p>', false)).toBe('one two three four');
        expect(source(
            '<p>The opaque rect that we report to the compositor is derived from the<br><a href="/x">opaque rectangle</a> of the render node, shrunk to whole surface pixels.</p>',
        )).toBe('The opaque rect that we report to the compositor is derived from the opaque rectangle of the render node, shrunk to whole surface pixels.');
    });

    it('只有 [1] 这类脚注标记的上下标可以并入整段', () => {
        expect(source('<p>Cats<sup class="reference"><a href="#n1">[1]</a></sup> purr <b>loudly</b>.</p>'))
            .toBe('Cats[1] purr loudly.');
        expect(source('<p>Area is <b>x</b><sup>2</sup></p>')).toBeNull();
        expect(source('<p>Water is H<sub>2</sub><i>O</i></p>')).toBeNull();
    });

    it('脱离文档的异常空值不会使整段骨架重建抛错', () => {
        const {document} = parseHTML('<html><body><p>Read <a href="/g">the guide</a> <sup>[1]</sup> now.</p></body></html>');
        const snapshot = createTranslationSourceSnapshot(document.body.firstElementChild as HTMLElement);
        const footnote = snapshot.clone.querySelector('sup')!;
        Object.defineProperty(footnote, 'textContent', {configurable: true, value: null});
        expect(buildWholeBlockTranslationSource(snapshot)).toBeNull();

        Object.defineProperty(footnote, 'textContent', {configurable: true, value: '[1]'});
        const gap = [...snapshot.clone.childNodes].find(node => node.nodeType === 3 && !node.nodeValue?.trim());
        expect(gap).toBeDefined();
        Object.defineProperty(gap, 'nodeValue', {configurable: true, value: null});
        expect(buildWholeBlockTranslationSource(snapshot)).toBeTypeOf('string');
    });

    it('无法无损拍平的骨架返回 null，由调用方逐槽请求', () => {
        expect(source('<p>Use <code>fetch</code> here</p>')).toBeNull();
        expect(source('<p>one<span translate="no">X</span>s</p>')).toBeNull();
        expect(source('<p>See <img src="a.png"> <b>here</b></p>')).toBeNull();
        expect(source('<p>Let <span class="katex">x</span> be <b>big</b></p>')).toBeNull();
        expect(source('<p>Was <del>ten</del> <b>eight</b></p>')).toBeNull();
        expect(source('<div>Intro <p>Nested <b>block</b></p></div>')).toBeNull();
        expect(source('<p>Only one slot</p>')).toBeNull();
    });

    it('被快照省略的隐藏文字与图标不阻止整块请求', () => {
        expect(source('<p>Open <span hidden>secret</span> the <b>door</b></p>')).toBe('Open the door');
    });
});


describe('候选扫描的失效 DOM 边界', () => {
    it('跳过入口枚举中已经失效的 collection 条目', () => {
        const {core} = page('<p>Readable paragraph.</p>');
        const root = {nodeType: 11, children: {length: 1, item: () => null}} as unknown as Node;
        expect([...core.discoverSteps(root)]).toEqual([]);
    });

    it('开放根发现跳过宿主 walker 返回的非元素节点', () => {
        const {document} = page('<article-card></article-card>');
        const host = document.querySelector('article-card')!;
        const shadow = host.attachShadow({mode: 'open'});
        Object.defineProperty(document, 'createTreeWalker', {value: () => {
            const nodes = [document.createTextNode('Unexpected walker text'), host];
            return {nextNode: () => nodes.shift() ?? null};
        }});
        expect(getOpenShadowRoots(document)).toEqual([shadow]);
    });

    it('普通 tooltip 类缺少 tooltip-inner 子元素时不按 tooltip 跳过，且自定义排除回调生效', () => {
        const {document} = page('<div class="tooltip" id="plain-tip"><span>Not tooltip inner</span></div><p id="excluded">Skip me</p>');
        const plainTip = document.getElementById('plain-tip')!;
        expect(isTranslationTooltip(plainTip)).toBe(false);
        const excluded = document.getElementById('excluded')!;
        expect(evaluateElementHardGuard(excluded, {isExcludedElement: (el) => el === excluded})).toEqual({
            prune: true,
            reason: 'excluded-tag',
        });
    });
});

describe('带有读屏副本的分行标题', () => {
    const headingMarkup = '<span class="visually-hidden">Turn AI into a competitive advantage.</span>' +
        '<span aria-hidden="true">Turn AI into</span><span aria-hidden="true">a competitive</span>' +
        '<span aria-hidden="true">advantage.</span>';

    it.each(['content', 'all'] as const)('一次发现标题的可见正文（%s）', scope => {
        const {document} = page(`<main><h2 id="title">\n${headingMarkup}<!-- 第三方排版注释 -->\n</h2></main>`);
        const heading = document.querySelector<HTMLElement>('#title')!;
        const core = new TranslationCandidateCore({scope});
        expect(core.discover(document).map(candidate => candidate.element)).toEqual([heading]);
        expect(core.resolve(heading.lastElementChild!.firstChild)?.element).toBe(heading);
        expect(extractTranslationText(heading)).toBe('Turn AI into a competitive advantage.');
        const snapshot = createTranslationSourceSnapshot(heading);
        expect(snapshot.slots.map(slot => slot.source)).toEqual(['Turn AI into', 'a competitive', 'advantage.']);
        expect(buildWholeBlockTranslationSource(snapshot)).toBe('Turn AI into a competitive advantage.');
        expect(snapshot.clone.querySelector('.visually-hidden')).toBeNull();
        const translation = document.createElement('span');
        translation.setAttribute('data-fr-translation-owned', 'true');
        translation.textContent = '把 AI 变成竞争优势。';
        heading.prepend(translation);
        expect(extractTranslationText(heading)).toBe('Turn AI into a competitive advantage.');
        translation.remove();
        const line = heading.lastElementChild!;
        const original = line.firstChild!;
        const slot = document.createElement('span');
        slot.className = 'fluent-read-single-slot';
        slot.setAttribute('data-fr-translation-owned', 'true');
        slot.setAttribute('translate', 'no');
        slot.append(original);
        line.append(slot);
        const protection = {sourceTextSlotHosts: new Set<Element>([slot])};
        expect(evaluateHardGuard(line).prune).toBe(false);
        expect(extractTranslationText(heading, undefined, undefined, protection))
            .toBe('Turn AI into a competitive advantage.');
        slot.replaceWith(original);
        heading.lastElementChild!.textContent = 'strength.';
        expect(extractTranslationText(heading)).toBe('Turn AI into a competitive strength.');
    });

    it.each([
        ['nav', headingMarkup],
        ['h2', headingMarkup.replace('class="visually-hidden"', '')],
        ['h2', headingMarkup + '<em>其他辅助信息</em>'],
        ['h2', headingMarkup.replace('Turn AI into a competitive advantage.', '')],
        ['h2', headingMarkup.replace('Turn AI into a competitive advantage.', '<strong>Readable copy</strong>')],
        ['h2', headingMarkup.replace('Turn AI into</span>', '<strong>Turn AI into</strong></span>')],
        ['h2', headingMarkup.replace('Turn AI into</span>', '<span class="fluent-read-single-slot">Turn AI into</span></span>')],
        ['h2', headingMarkup.replace('Turn AI into</span>', '<span class="fluent-read-single-slot" data-fr-translation-owned="true">Turn AI into</span><span>extra</span></span>')],
        ['h2', headingMarkup.replace('a competitive</span>', 'a competitive</span> stray text ').replace('visually-hidden','sr-only')],
        ['h2', '<span class="sr-only">Read this accessible title.</span>' + '<span aria-hidden="true">Words</span>'.repeat(12)],
        ['h2', '<span class="sr-only">Read this accessible title.</span><span aria-hidden="true">One line</span><span data-fr-translation-owned="true"></span>'],
        ['h2', '<span aria-hidden="true">Decorative lettering</span><span aria-hidden="true">More decoration</span>'],
        ['h2', headingMarkup.replace(/aria-hidden="true"/gu, 'aria-hidden="true" hidden')],
        ['h2', headingMarkup.replace(/aria-hidden="true"/gu, 'aria-hidden="true" translate="no"')],
    ])('保留隐藏和禁译规则（%s）', (tag, markup) => {
        const {document} = page(`<main><${tag}>${markup}</${tag}></main>`);
        const marked = Array.from(document.querySelectorAll('[aria-hidden="true"]'));
        expect(marked.every(node => evaluateHardGuard(node).prune)).toBe(true);
    });
});
