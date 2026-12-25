/**
 * @file tests/fullPageStateEdges.test.ts
 * 文件职责：补齐全文翻译状态层 6 个模块的剩余边界分支覆盖测试。
 * 主要内容：覆盖 artifactTrust 的缺省签名与外层 ShortPixel 漂移、tooltipPassthrough 的缺失 querySelectorAll/非 tooltip 后代/纯交互过滤/缺失引用桶、layoutOverrides 的并发状态清理/非 HTMLElement 祖先/失效租约与对账退出、replayContract 的单语槽行内代码校验与外壳许可、sourceStructureSignature 的字符预算溢出/空 namespaceURI/溢出身份与 style 变更、ownershipIndex 的合成段歧义/游离文本槽/深层回退归属与空子节点项。
 * 模块边界：仅验证 src/features/full-page-translation/content/state/ 下 6 个状态模块的纯内存与 DOM 契约，不发起网络请求或依赖真实浏览器。
 */
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {id: 'test-ext', getURL: (path: string) => `chrome-extension://test-ext/${path}`},
        storage: {local: {get: vi.fn(async () => ({})), set: vi.fn(async () => undefined)}},
    },
}));
vi.mock('@/src/services/config/store', () => ({
    config: {style: 0, to: 'zh-Hans', display: 1, on: true, personalCorrectionsEnabled: false},
    subscribeConfig: () => () => undefined,
}));

import {
    consumeBilingualArtifactHostWriteBudget,
    isTrustedBilingualArtifactWithHostClass,
    resetAllBilingualArtifactHostWriteBudgets,
} from '@/src/features/full-page-translation/content/state/artifactTrust';
import {
    acquireSharedTranslationLayoutOverride,
    isTranslationLayoutOverrideMutation,
    liveSharedTranslationLayoutOverride,
    reconcileSharedTranslationLayoutOverrides,
    releaseTranslationHeightOverride,
    restoreSharedTranslationLayoutOverride,
    sharedLayoutOverrides,
    translationLayoutAncestorChain,
} from '@/src/features/full-page-translation/content/state/layoutOverrides';
import {
    activeRefsByNode,
    clearOwnershipIndex,
    getTranslationOwnersForRemovedNode,
    resolveTranslationStateNode,
    stateOwnerForMutation,
    states,
    trackActiveNode,
} from '@/src/features/full-page-translation/content/state/ownershipIndex';
import {
    inlineCodeReplaySourceIsCurrent,
} from '@/src/features/full-page-translation/content/state/replayContract';
import {
    dirtyOverflowOwnerForMutation,
    getTranslationOverflowGenerationIdentity,
    getTranslationSourceStructureSignature,
} from '@/src/features/full-page-translation/content/state/sourceStructureSignature';
import {
    attachTooltipPassthrough,
    collectTranslationTooltips,
    detachTooltipPassthrough,
} from '@/src/features/full-page-translation/content/state/tooltipPassthrough';
import {
    SOURCE_MUTATION_ANCESTOR_DEPTH_BUDGET,
    SOURCE_STRUCTURE_CHARACTER_BUDGET,
    SOURCE_STRUCTURE_OVERFLOW,
    type TranslationState,
} from '@/src/features/full-page-translation/content/state/types';

let doc: Document;
const trackedOwners: HTMLElement[] = [];

function setupDom(html = '<html><body><main id="main"><p id="p">Hello world.</p></main></body></html>') {
    const parsed = parseHTML(html);
    doc = parsed.document as unknown as Document;
    const view = parsed.document.defaultView as unknown as Record<string, unknown>;
    for (const name of ['Node', 'Element', 'HTMLElement', 'MutationObserver', 'ShadowRoot']) {
        vi.stubGlobal(name, view[name]);
    }
    if (typeof (parsed.document.defaultView as Window & {getComputedStyle?: unknown}).getComputedStyle !== 'function') {
        Object.defineProperty(parsed.document.defaultView, 'getComputedStyle', {
            configurable: true,
            value: () => ({
                display: 'block',
                visibility: 'visible',
                contentVisibility: 'visible',
                opacity: '1',
                whiteSpace: 'normal',
                fontFamily: 'sans-serif',
            }),
        });
    }
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', parsed.document.defaultView);
    return parsed;
}

function makeState(overrides: Partial<TranslationState> = {}): TranslationState {
    return {
        mode: 'bilingual',
        kind: 'content',
        phase: 'translated',
        generation: 1,
        sourceText: 'Hello world.',
        sourceHTML: 'Hello world.',
        syntheticSegment: false,
        originalStyleAttribute: null,
        originalClassAttribute: null,
        originalTextValues: [],
        controller: new AbortController(),
        ...overrides,
    };
}

function registerOwner(owner: HTMLElement, state: TranslationState): TranslationState {
    states.set(owner, state);
    trackActiveNode(owner);
    trackedOwners.push(owner);
    return state;
}

function makeMutation(init: {
    type: MutationRecordType;
    target: Node;
    attributeName?: string | null;
    oldValue?: string | null;
    addedNodes?: Node[];
    removedNodes?: Node[];
}): MutationRecord {
    return {
        type: init.type,
        target: init.target,
        attributeName: init.attributeName ?? null,
        attributeNamespace: null,
        oldValue: init.oldValue ?? null,
        addedNodes: (init.addedNodes ?? []) as unknown as NodeList,
        removedNodes: (init.removedNodes ?? []) as unknown as NodeList,
        previousSibling: null,
        nextSibling: null,
    };
}

afterEach(() => {
    for (const owner of trackedOwners.splice(0)) {
        clearOwnershipIndex(owner);
        states.delete(owner);
        activeRefsByNode.delete(owner);
    }
    resetAllBilingualArtifactHostWriteBudgets();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('artifactTrust edge branches', () => {
    it('handles undefined sourceStructureSignature and ignores data-spai-bg-prepared="1" on wrapper', () => {
        setupDom();
        const owner = doc.getElementById('p')!;
        const stateWithoutSig = makeState({sourceStructureSignature: undefined});
        expect(consumeBilingualArtifactHostWriteBudget(owner, stateWithoutSig)).toBe(true);

        const template = doc.createElement('font');
        template.className = 'fluent-read-bilingual-content';
        template.setAttribute('data-fr-translation-owned', 'true');
        template.setAttribute('data-spai-bg-prepared', '1');
        template.innerHTML = '你好，世界。';

        const artifact = doc.createElement('font');
        artifact.className = 'fluent-read-bilingual-content';
        artifact.setAttribute('data-fr-translation-owned', 'true');
        artifact.innerHTML = '你好，世界。';

        const stateWithArtifact = makeState({
            bilingualHTML: template.innerHTML,
            bilingualContentTemplate: template,
        });
        expect(isTrustedBilingualArtifactWithHostClass(artifact, stateWithArtifact)).toBe(true);

        template.classList.add('expected-style-class');
        expect(isTrustedBilingualArtifactWithHostClass(artifact, stateWithArtifact)).toBe(false);
    });
});

describe('tooltipPassthrough edge branches', () => {
    it('handles missing querySelectorAll, non-tooltip descendants, interactive-only list, and missing owners map entry', () => {
        setupDom('<html><body><div id="host"><div class="tooltip" id="fake">not real</div></div></body></html>');
        const host = doc.getElementById('host')!;
        expect(collectTranslationTooltips(host)).toEqual([]);

        const noQsaHost = doc.getElementById('host')!;
        Object.defineProperty(noQsaHost, 'querySelectorAll', {configurable: true, value: undefined});
        expect(collectTranslationTooltips(noQsaHost)).toEqual([]);

        const interactiveTooltip = doc.createElement('div');
        interactiveTooltip.setAttribute('role', 'tooltip');
        interactiveTooltip.setAttribute('tabindex', '0');
        attachTooltipPassthrough(host, [interactiveTooltip]);
        expect(interactiveTooltip.hasAttribute('data-fr-tooltip-passthrough')).toBe(false);

        const plainTooltip = doc.createElement('div');
        plainTooltip.setAttribute('role', 'tooltip');
        attachTooltipPassthrough(host, [plainTooltip]);
        expect(plainTooltip.getAttribute('data-fr-tooltip-passthrough')).toBe('true');

        const origGet = WeakMap.prototype.get;
        WeakMap.prototype.get = function (this: WeakMap<object, unknown>, key: object) {
            if (key === plainTooltip) return undefined;
            return origGet.call(this, key);
        };
        try {
            detachTooltipPassthrough(host);
        } finally {
            WeakMap.prototype.get = origGet;
        }
        expect(plainTooltip.getAttribute('data-fr-tooltip-passthrough')).toBe('true');
        plainTooltip.removeAttribute('data-fr-tooltip-passthrough');
    });
});

describe('layoutOverrides edge branches', () => {
    it('handles state removed during disconnected owner callback and non-HTMLElement ancestors', () => {
        setupDom('<html><body><div id="box"><p id="a">A</p><p id="b">B</p></div></body></html>');
        const box = doc.getElementById('box')!;
        const ownerA = doc.getElementById('a')!;
        const ownerB = doc.getElementById('b')!;
        registerOwner(ownerA, makeState({sourceText: 'A', sourceHTML: 'A'}));
        registerOwner(ownerB, makeState({sourceText: 'B', sourceHTML: 'B'}));

        expect(acquireSharedTranslationLayoutOverride(
            ownerA, box, [{property: 'overflow', value: 'visible', priority: 'important'}], () => undefined,
        )).toBe(true);
        expect(acquireSharedTranslationLayoutOverride(
            ownerB, box, [{property: 'overflow', value: 'visible', priority: 'important'}], () => undefined,
        )).toBe(true);

        expect(isTranslationLayoutOverrideMutation(box)).toBe(true);
        box.setAttribute('style', 'color: red');
        expect(isTranslationLayoutOverrideMutation(box)).toBe(false);

        ownerA.remove();
        ownerB.remove();
        const result = liveSharedTranslationLayoutOverride(box, (owner) => {
            if (owner === ownerA) {
                states.delete(ownerB);
            } else {
                states.delete(owner);
            }
        });
        expect(result).toBe(sharedLayoutOverrides.get(box));

        const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
        const inner = doc.createElement('span');
        svg.appendChild(inner);
        doc.body.appendChild(svg);
        const chain = translationLayoutAncestorChain(inner);
        expect(chain).not.toContain(svg);
    });

    it('handles missing override during reconcile, disconnected/unrelated override element, and dead owner ref on height release', () => {
        setupDom('<html><body><div id="wrap"><p id="p">P</p></div><div id="other">O</div></body></html>');
        const wrap = doc.getElementById('wrap')!;
        const other = doc.getElementById('other')!;
        const owner = doc.getElementById('p')!;
        const state = registerOwner(owner, makeState());

        expect(acquireSharedTranslationLayoutOverride(
            owner, wrap, [{property: 'height', value: 'auto', priority: 'important'}], () => undefined,
        )).toBe(true);
        const savedOverride = sharedLayoutOverrides.get(wrap)!;
        restoreSharedTranslationLayoutOverride(wrap, savedOverride);
        // wrap remains in state.layoutOverrideElements while absent from sharedLayoutOverrides
        expect(reconcileSharedTranslationLayoutOverrides(owner, () => undefined)).toBe(true);

        expect(acquireSharedTranslationLayoutOverride(
            owner, other, [{property: 'height', value: 'auto', priority: 'important'}], () => undefined,
        )).toBe(true);
        expect(reconcileSharedTranslationLayoutOverrides(owner, () => undefined)).toBe(false);

        other.remove();
        expect(reconcileSharedTranslationLayoutOverrides(owner, () => undefined)).toBe(false);

        const heightBox = doc.createElement('div');
        doc.body.appendChild(heightBox);
        expect(acquireSharedTranslationLayoutOverride(
            owner, heightBox, [{property: 'height', value: 'auto', priority: 'important'}], () => undefined,
        )).toBe(true);
        const heightOverride = sharedLayoutOverrides.get(heightBox)!;
        const deadRef = {deref: () => undefined} as unknown as WeakRef<HTMLElement>;
        heightOverride.owners.add(deadRef);
        state.layoutOverrideElements?.add(heightBox);
        releaseTranslationHeightOverride(heightBox);
        expect(sharedLayoutOverrides.has(heightBox)).toBe(false);
    });
});

describe('replayContract edge branches', () => {
    function buildSingleSlotParagraph() {
        setupDom('<html><body><main><p id="p"></p></main></body></html>');
        const p = doc.getElementById('p')!;

        const host0 = doc.createElement('span');
        host0.className = 'fluent-read-single-slot';
        host0.setAttribute('data-fr-translation-owned', 'true');
        host0.setAttribute('translate', 'no');
        const src0 = doc.createTextNode('Run ');
        host0.appendChild(src0);

        const code = doc.createElement('code');
        code.textContent = 'npm test';

        const host1 = doc.createElement('span');
        host1.className = 'fluent-read-single-slot';
        host1.setAttribute('data-fr-translation-owned', 'true');
        host1.setAttribute('translate', 'no');
        const src1 = doc.createTextNode(' now.');
        host1.appendChild(src1);

        p.append(host0, code, host1);

        const replay = {
            sources: ['Run', 'now.'],
            translations: ['运行', '现在。'],
            inlineCodeTexts: ['npm test'],
            inlineCodeSourceTexts: ['Run ', ' now.'],
            inlineCodeClasses: [null],
            targetLanguage: 'zh-Hans',
            style: 0,
        };
        const singleTextSlotHosts = [
            {host: host0, source: src0, sourceValue: 'Run '},
            {host: host1, source: src1, sourceValue: ' now.'},
        ];
        const state = makeState({
            mode: 'single',
            allowTopLevelApplicationShell: true,
            bilingualReplay: replay,
            singleTextSlotHosts,
        });
        return {p, host0, host1, src0, src1, code, replay, singleTextSlotHosts, state};
    }

    it('accepts valid single-mode inline code replay with allowTopLevelApplicationShell', () => {
        const {p, state} = buildSingleSlotParagraph();
        expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(true);
    });

    it('rejects duplicate hosts, child count mismatch, invalid slot hosts, and non-element code node', () => {
        // Duplicate host entry
        {
            const {p, host0, src0, src1, state} = buildSingleSlotParagraph();
            state.singleTextSlotHosts = [
                {host: host0, source: src0, sourceValue: 'Run '},
                {host: host0, source: src1, sourceValue: ' now.'},
            ];
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
        }

        // Extra child node
        {
            const {p, state} = buildSingleSlotParagraph();
            p.appendChild(doc.createTextNode('extra'));
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
        }

        // Missing record (untracked child element in slot position)
        {
            const {p, host0, state} = buildSingleSlotParagraph();
            const stranger = doc.createElement('span');
            p.replaceChild(stranger, host0);
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
        }

        // child.nodeType !== 1
        {
            const {p, host0, state} = buildSingleSlotParagraph();
            Object.defineProperty(host0, 'nodeType', {configurable: true, value: 3});
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
            delete (host0 as unknown as {nodeType?: number}).nodeType;
        }

        // Host missing OWNED_SINGLE_TEXT_SOURCE_SELECTOR attribute
        {
            const {p, host0, state} = buildSingleSlotParagraph();
            host0.removeAttribute('translate');
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
        }

        // Host childNodes.length !== 1
        {
            const {p, host0, state} = buildSingleSlotParagraph();
            host0.appendChild(doc.createTextNode('x'));
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
        }

        // Host firstChild !== record.source
        {
            const {p, host0, src0, state} = buildSingleSlotParagraph();
            const replacement = doc.createTextNode('Run ');
            host0.replaceChild(replacement, src0);
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
        }

        // record.source.data !== record.sourceValue
        {
            const {p, src0, state} = buildSingleSlotParagraph();
            src0.data = 'Stop ';
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
        }

        //hosts[index / 2]?.host !== child (swapped valid hosts)
        {
            const {p, host0, host1, code, state} = buildSingleSlotParagraph();
            p.replaceChildren(host1, code, host0);
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
        }

        // Non-element node at inline code position
        {
            const {p, code, state} = buildSingleSlotParagraph();
            p.replaceChild(doc.createTextNode('npm test'), code);
            expect(inlineCodeReplaySourceIsCurrent(p, state)).toBe(false);
        }
    });
});

describe('sourceStructureSignature edge branches', () => {
    it('returns overflow on pushSingle, close, text pushPair, omitted pushSingle, open pushSingle, and semantic-class pushPair', () => {
        setupDom();

        const makeRoot = (tag = 'div') => doc.createElement(tag);
        const openTokenLen = (el: Element) => ('open:' + (el.namespaceURI ?? '') + ':' + el.localName).length;
        const setBudgetTitle = (el: Element, remaining: number) => {
            const used = openTokenLen(el) + 'title'.length;
            const len = Math.max(0, SOURCE_STRUCTURE_CHARACTER_BUDGET - used - remaining);
            el.setAttribute('title', 'a'.repeat(len));
        };

        // 1. close token overflows pushSingle (L66, L93)
        {
            const root = makeRoot();
            setBudgetTitle(root, 0);
            expect(getTranslationSourceStructureSignature(root)).toBe(SOURCE_STRUCTURE_OVERFLOW);
        }

        // 2. text pushPair overflows because kind='text' pushes past budget (L124)
        {
            const root = makeRoot();
            setBudgetTitle(root, 2);
            root.appendChild(doc.createTextNode('hi'));
            expect(getTranslationSourceStructureSignature(root)).toBe(SOURCE_STRUCTURE_OVERFLOW);
        }

        // 3. omitted tag pushSingle overflows (L131) + null namespaceURI on omitted tag (L131:74)
        {
            const root = makeRoot();
            setBudgetTitle(root, 0);
            const script = doc.createElement('script');
            root.appendChild(script);
            expect(getTranslationSourceStructureSignature(root)).toBe(SOURCE_STRUCTURE_OVERFLOW);

            const cleanRoot = makeRoot();
            const nullNsScript = doc.createElement('script');
            Object.defineProperty(nullNsScript, 'namespaceURI', {configurable: true, value: null});
            cleanRoot.appendChild(nullNsScript);
            expect(getTranslationSourceStructureSignature(cleanRoot)).toMatch(/^s64:/);
        }

        // 4. open tag pushSingle overflows (L134) + null namespaceURI on open tag (L134:67)
        {
            const root = makeRoot();
            setBudgetTitle(root, 0);
            root.appendChild(doc.createElement('span'));
            expect(getTranslationSourceStructureSignature(root)).toBe(SOURCE_STRUCTURE_OVERFLOW);

            const nullNsRoot = makeRoot();
            Object.defineProperty(nullNsRoot, 'namespaceURI', {configurable: true, value: null});
            expect(getTranslationSourceStructureSignature(nullNsRoot)).toMatch(/^s64:/);
        }

        // 5. semantic-class pushPair overflows (L141-142)
        {
            const root = makeRoot();
            root.className = 'notranslate';
            setBudgetTitle(root, 0);
            expect(getTranslationSourceStructureSignature(root)).toBe(SOURCE_STRUCTURE_OVERFLOW);
        }

        // 6. childNodes.item returning null (L150 false branch)
        {
            const root = makeRoot();
            const child = doc.createElement('span');
            root.appendChild(child);
            const fakeNodes = {
                length: 2,
                item: (index: number) => (index === 0 ? child : null),
            };
            Object.defineProperty(root, 'childNodes', {configurable: true, value: fakeNodes});
            expect(getTranslationSourceStructureSignature(root)).toMatch(/^s64:/);
        }
    });

    it('preserves descendant semantic classes/visibility styles in overflow identity and detects style visibility mutations', () => {
        setupDom('<html><body><div id="owner"><span id="child" class="notranslate deco" style="display: inline-block; visibility: hidden; color: red;">Hi</span></div></body></html>');
        const owner = doc.getElementById('owner')!;
        const child = doc.getElementById('child')!;
        const identity = getTranslationOverflowGenerationIdentity(owner);
        expect(identity).toContain('notranslate');
        expect(identity).toContain('visibility');

        const state = makeState({
            sourceStructureSignature: SOURCE_STRUCTURE_OVERFLOW,
            sourceOverflowGenerationIdentity: identity,
        });
        // Non-visibility style change returns false immediately
        child.setAttribute('style', 'visibility: hidden; color: blue;');
        expect(dirtyOverflowOwnerForMutation(owner, state, makeMutation({
            type: 'attributes',
            target: child,
            attributeName: 'style',
            oldValue: 'visibility: hidden; color: red;',
        }))).toBe(false);

        // Visibility style change falls through and marks sourceStructureDirty
        child.setAttribute('style', 'visibility: visible; color: blue;');
        expect(dirtyOverflowOwnerForMutation(owner, state, makeMutation({
            type: 'attributes',
            target: child,
            attributeName: 'style',
            oldValue: 'visibility: hidden; color: blue;',
        }))).toBe(true);
        expect(state.sourceStructureDirty).toBe(true);
    });
});

describe('ownershipIndex edge branches', () => {
    it('handles clearOwnershipIndex when activeRefsByNode entry is already absent', () => {
        setupDom();
        const owner = doc.getElementById('p')!;
        const state = registerOwner(owner, makeState());
        // Seed indexedNodesByOwner via refreshOwnershipIndex indirectly through layout override acquisition
        acquireSharedTranslationLayoutOverride(
            owner, owner, [{property: 'overflow', value: 'visible', priority: 'important'}], () => undefined,
        );
        activeRefsByNode.delete(owner);
        expect(() => clearOwnershipIndex(owner)).not.toThrow();
        expect(state.layoutOverrideElements?.has(owner)).toBe(true);
    });

    it('resolves synthetic segment candidates and handles ambiguous/non-matching segments and detached text nodes', () => {
        setupDom();
        const host = doc.createElement('div');
        doc.body.appendChild(host);

        const seg1 = doc.createElement('span');
        seg1.className = 'fluent-read-source-line';
        seg1.setAttribute('data-fr-translation-segment', 'true');
        registerOwner(seg1, makeState({
            syntheticSegment: true,
            syntheticHost: host,
            kind: 'content',
            scope: 'content',
        }));
        host.appendChild(doc.createComment('note'));
        host.appendChild(doc.createTextNode('   '));
        host.appendChild(doc.createElement('img'));
        host.appendChild(seg1);

        expect(resolveTranslationStateNode({element: host, kind: 'content', scope: 'content', reason: 'test'})).toBe(seg1);

        // Second matching segment makes host ambiguous -> returns host
        const seg2 = doc.createElement('span');
        seg2.className = 'fluent-read-source-line';
        seg2.setAttribute('data-fr-translation-segment', 'true');
        registerOwner(seg2, makeState({
            syntheticSegment: true,
            syntheticHost: host,
            kind: 'content',
            scope: 'content',
        }));
        host.appendChild(seg2);
        expect(resolveTranslationStateNode({element: host, kind: 'content', scope: 'content', reason: 'test'})).toBe(host);

        // Non-matching syntheticSegment / syntheticHost / kind / scope / class
        seg2.remove();
        states.set(seg1, makeState({syntheticSegment: false, syntheticHost: host, kind: 'content', scope: 'content'}));
        expect(resolveTranslationStateNode({element: host, kind: 'content', scope: 'content', reason: 'test'})).toBe(host);

        states.set(seg1, makeState({syntheticSegment: true, syntheticHost: doc.body, kind: 'content', scope: 'content'}));
        expect(resolveTranslationStateNode({element: host, kind: 'content', scope: 'content', reason: 'test'})).toBe(host);

        states.set(seg1, makeState({syntheticSegment: true, syntheticHost: host, kind: 'control', scope: 'content'}));
        expect(resolveTranslationStateNode({element: host, kind: 'content', scope: 'content', reason: 'test'})).toBe(host);

        states.set(seg1, makeState({syntheticSegment: true, syntheticHost: host, kind: 'content', scope: 'floating'}));
        expect(resolveTranslationStateNode({element: host, kind: 'content', scope: 'content', reason: 'test'})).toBe(host);

        states.set(seg1, makeState({syntheticSegment: true, syntheticHost: host, kind: 'content', scope: 'content'}));
        seg1.className = 'other';
        expect(resolveTranslationStateNode({element: host, kind: 'content', scope: 'content', reason: 'test'})).toBe(host);

        // Detached Text node with null parentElement
        const detachedText = doc.createTextNode('orphan');
        expect(resolveTranslationStateNode({
            element: host,
            kind: 'content',
            nodes: [detachedText],
            reason: 'test',
        })).toBeNull();
    });

    it('resolves closest fallback owner beyond ancestor depth budget and skips null child items on removal', () => {
        setupDom();
        const outer = doc.createElement('div');
        doc.body.appendChild(outer);
        let cursor = outer;
        const innerDepth = 2;
        let inner = outer;
        for (let i = 0; i < SOURCE_MUTATION_ANCESTOR_DEPTH_BUDGET + 10; i += 1) {
            const next = doc.createElement('div');
            cursor.appendChild(next);
            cursor = next;
            if (i === innerDepth) inner = next;
        }
        const unrelated = doc.createElement('div');
        doc.body.appendChild(unrelated);
        const stale = doc.createElement('div');

        registerOwner(outer, makeState());
        registerOwner(inner, makeState());
        registerOwner(unrelated, makeState());

        const outerRef = trackActiveNode(outer);
        const innerRef = trackActiveNode(inner);
        const unrelatedRef = trackActiveNode(unrelated);
        const staleRef = new WeakRef(stale);
        const deadRef = {deref: () => undefined} as unknown as WeakRef<HTMLElement>;

        // outer then inner -> inner wins (closest.contains(owner) is true)
        const fallbacks1 = new Set<WeakRef<HTMLElement>>([deadRef, staleRef, unrelatedRef, outerRef, innerRef]);
        expect(stateOwnerForMutation(makeMutation({type: 'characterData', target: cursor}), fallbacks1)).toBe(inner);
        expect(fallbacks1.has(deadRef)).toBe(false);
        expect(fallbacks1.has(staleRef)).toBe(false);

        // inner then outer -> inner still wins (closest.contains(owner) is false)
        const fallbacks2 = new Set<WeakRef<HTMLElement>>([innerRef, outerRef]);
        expect(stateOwnerForMutation(makeMutation({type: 'characterData', target: cursor}), fallbacks2)).toBe(inner);

        // getTranslationOwnersForRemovedNode skips null childNodes.item(index)
        const container = doc.createElement('div');
        const fakeChildren = {
            length: 2,
            item: (index: number) => (index === 0 ? outer : null),
        };
        Object.defineProperty(container, 'childNodes', {configurable: true, value: fakeChildren});
        expect(getTranslationOwnersForRemovedNode(container)).toEqual([]);
    });
});
