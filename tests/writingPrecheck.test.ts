/**
 * @file tests/writingPrecheck.test.ts
 * 文件职责：全面测试本地毫秒级写作预检核心引擎、控制器（180ms 防抖/IME 保护/CSS.highlights/清理）、两段式会话编排以及后台 precheckHints 协议。
 * 主要内容：覆盖英语拼写/重复词/a-an 冠词/标点/中英混排间距、忽略词与跳过代码/URL、后端故障兜底回退、IME 组合态严格保护、CSS.highlights 注册与彻底注销、视口防遮挡定位与 AI 深度润色升级路径。
 * 模块边界：纯离线 Vitest 单元测试，不发起真实网络请求。
 */

import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    applyPrecheckFix,
    createBuiltinWritingPrecheckBackend,
    createWritingPrecheckEngine,
    extractSentenceContext,
    formatPrecheckHints,
    type WritingPrecheckIssue,
} from '@/src/core/writing-precheck';
import {
    buildPrecheckTextRange,
    computePrecheckCardPosition,
    createWritingPrecheckController,
    PRECHECK_HIGHLIGHT_ACTIVE_NAME,
    PRECHECK_HIGHLIGHT_ERROR_NAME,
    PRECHECK_HIGHLIGHT_STYLE_CSS,
    PRECHECK_HIGHLIGHT_STYLE_ID,
    PRECHECK_HIGHLIGHT_STYLE_NAME,
} from '@/src/features/writing-assistant/precheck/controller';
import {createWritingPrecheckSession} from '@/src/features/writing-assistant/precheck/session';
import {parseWritingRequest} from '@/src/features/writing-assistant/background';
import {writingPrecheckChineseMessages, writingPrecheckMessages} from '@/src/core/i18n/messages/writingPrecheck';

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

interface MockRange {
    startNode: Node | null;
    startOffset: number;
    endNode: Node | null;
    endOffset: number;
    setStart(node: Node, offset: number): void;
    setEnd(node: Node, offset: number): void;
    getBoundingClientRect(): {left: number; top: number; right: number; bottom: number; width: number; height: number};
}

function installMockRange(doc: Document) {
    (doc as unknown as {createRange: () => MockRange}).createRange = (): MockRange => {
        const range: MockRange = {
            startNode: null,
            startOffset: 0,
            endNode: null,
            endOffset: 0,
            setStart(node: Node, offset: number) {
                range.startNode = node;
                range.startOffset = offset;
            },
            setEnd(node: Node, offset: number) {
                range.endNode = node;
                range.endOffset = offset;
            },
            getBoundingClientRect() {
                return {left: 40, top: 60, right: 120, bottom: 80, width: 80, height: 20};
            },
        };
        return range;
    };
}

describe('local writing precheck engine (<5ms)', () => {
    it('detects spelling, repeated words, articles, punctuation, and CJK-Latin spacing accurately', async () => {
        expect(writingPrecheckChineseMessages['writingPrecheck.title']).toBeTruthy();
        expect(Object.keys(writingPrecheckMessages)).toHaveLength(8);

        const engine = createWritingPrecheckEngine();
        expect(engine.getBackendId()).toBe('builtin-ts');

        const text = 'Teh quick TEH brown recieve a apple and an book and a hour and an university ,  the the end,, 使用TypeScript进行开发. `recieve the the a apple foo ,  bar,, 用TS测` https://example.com/teh user@recieve.com had had that that.';
        const result = await engine.check(text);

        expect(result.backendId).toBe('builtin-ts');
        expect(result.truncated).toBe(false);
        expect(result.elapsedMs).toBeLessThan(100);

        const byRule = (ruleId: string) => result.issues.filter(item => item.ruleId === ruleId);
        expect(byRule('spelling-common-typo').map(i => [i.matchedText, i.suggestions[0]?.replacement])).toEqual([
            ['Teh', 'The'],
            ['TEH', 'THE'],
            ['recieve', 'receive'],
        ]);
        expect(byRule('grammar-indefinite-article').map(i => [i.matchedText, i.suggestions[0]?.replacement])).toEqual([
            ['a apple', 'an apple'],
            ['an book', 'a book'],
            ['a hour', 'an hour'],
            ['an university', 'a university'],
        ]);
        expect(byRule('punctuation-space-before').map(i => i.suggestions[0]?.replacement)).toEqual([',']);
        expect(byRule('punctuation-double-space')).toHaveLength(1);
        expect(byRule('repetition-duplicate-word').map(i => i.matchedText)).toEqual(['the the']);
        expect(byRule('punctuation-repeated').map(i => i.suggestions[0]?.replacement)).toEqual([',']);
        expect(byRule('spacing-cjk-latin').map(i => i.suggestions[0]?.replacement)).toEqual([
            '用 TypeScript',
            'TypeScript 进',
        ]);
        // Skipped spans (`recieve`, URL, email) and intentional duplicates (`had had`, `that that`) must NOT be flagged
        expect(result.issues.some(i => i.matchedText === 'had had' || i.matchedText === 'that that')).toBe(false);

        // Correct articles and CJK spacing disabled branch
        const clean = await engine.check('An hour with a user and a book. 使用TypeScript', {checkCjkSpacing: false});
        expect(clean.issues).toEqual([]);
        expect((await engine.check('   ')).issues).toEqual([]);
    });

    it('supports ignored words, ignored issue ids, disabled rules, truncation, and pluggable backend fallback', async () => {
        const engine = createWritingPrecheckEngine();
        const full = await engine.check('teh recieve a apple', {maxLength: 11});
        expect(full.truncated).toBe(true);
        expect(full.issues.map(i => i.matchedText)).toEqual(['teh', 'recieve']);

        const filtered = await engine.check('teh recieve', {
            ignoredWords: ['teh'],
            ignoredIssueIds: [full.issues[1]!.id],
        });
        expect(filtered.issues).toEqual([]);

        const ruleDisabled = await engine.check('teh the the', {disabledRules: ['spelling-common-typo']});
        expect(ruleDisabled.issues.map(i => i.ruleId)).toEqual(['repetition-duplicate-word']);

        // Pluggable primary backend with duplicate & invalid-range entries
        const duplicateIssue: WritingPrecheckIssue = {
            id: 'custom:0:3:foo',
            start: 0,
            end: 3,
            matchedText: 'foo',
            category: 'grammar',
            severity: 'error',
            ruleId: 'custom',
            message: 'custom msg',
            suggestions: [],
        };
        engine.setBackend({
            id: 'harper-wasm',
            label: 'Harper',
            check: () => [
                duplicateIssue,
                duplicateIssue,
                {...duplicateIssue, id: 'bad', start: 5, end: 2},
            ],
        });
        expect(engine.getBackendId()).toBe('harper-wasm');
        const customRes = await engine.check('foo bar');
        expect(customRes.backendId).toBe('harper-wasm');
        expect(customRes.issues).toHaveLength(1);

        // Primary backend throws -> seamless fallback to builtin-ts
        engine.setBackend({
            id: 'broken-wasm',
            label: 'Broken',
            check: () => { throw new Error('WASM_CRASH'); },
        });
        const recovered = await engine.check('teh test');
        expect(recovered.backendId).toBe('builtin-ts');
        expect(recovered.issues.map(i => i.matchedText)).toEqual(['teh']);

        // Even if fallback throws, returns safe empty result
        const resilient = createWritingPrecheckEngine({
            fallbackBackend: {
                id: 'failing-fallback',
                label: 'Failing',
                check: () => { throw new Error('BOOM'); },
            },
        });
        expect((await resilient.check('teh')).issues).toEqual([]);

        // Reset backend to null falls back to builtin-ts
        engine.setBackend(null);
        expect(engine.getBackendId()).toBe('builtin-ts');
        expect(createBuiltinWritingPrecheckBackend().id).toBe('builtin-ts');
    });

    it('applies fixes, extracts sentence context, and formats bounded precheck hints', () => {
        expect(applyPrecheckFix('Hello teh world', {start: 6, end: 9}, 'the')).toBe('Hello the world');
        expect(extractSentenceContext('', 0, 0)).toBe('');
        expect(extractSentenceContext('First sentence. Hello teh world! Third one.', 22, 25)).toBe('Hello teh world!');
        expect(extractSentenceContext('Only sentence without period', 5, 10)).toBe('Only sentence without period');

        const hints = formatPrecheckHints([
            {
                id: '1', start: 0, end: 3, matchedText: 'teh', category: 'spelling', severity: 'error',
                ruleId: 'r1', message: 'typo\nfix', suggestions: [{replacement: 'the', label: 'the'}],
            },
            {
                id: '2', start: 4, end: 8, matchedText: 'word', category: 'spacing', severity: 'style',
                ruleId: 'r2', message: 'check style', suggestions: [],
            },
        ], 1);
        expect(hints).toHaveLength(1);
        expect(hints[0]).toContain('"teh" -> "the"');

        const allHints = formatPrecheckHints([
            {
                id: '2', start: 4, end: 8, matchedText: 'word', category: 'spacing', severity: 'style',
                ruleId: 'r2', message: 'style', suggestions: [],
            },
        ]);
        expect(allHints[0]).toBe('[spacing] "word" (style)');
    });
});

describe('precheck controller, IME protection, CSS.highlights, and two-stage session', () => {
    it('debounces input by 180ms, protects IME composition, manages CSS.highlights, and cleans up on unmount', async () => {
        vi.useFakeTimers();
        const {document} = parseHTML('<!doctype html><html><head></head><body><div contenteditable="true"><!-- note --><span>teh</span> 使用TS</div></body></html>');
        installMockRange(document as unknown as Document);
        const editor = document.querySelector('div')! as unknown as HTMLElement;

        const registryStore = new Map<string, unknown>();
        const registry = {
            set: vi.fn((k: string, v: unknown) => { registryStore.set(k, v); }),
            delete: vi.fn((k: string) => registryStore.delete(k)),
        };
        const createHighlight = vi.fn((...ranges: AbstractRange[]) => ({ranges}));

        const snapshots: number[] = [];
        const controller = createWritingPrecheckController({
            highlightRegistry: registry,
            createHighlight,
            onChange: state => snapshots.push(state.issues.length),
        });

        controller.attach(editor);
        controller.attach(editor); // idempotent re-attach

        await vi.advanceTimersByTimeAsync(180);
        const state = controller.getState();
        expect(state.issues.length).toBeGreaterThanOrEqual(2);
        expect(state.highlightMode).toBe('css-highlights');
        expect(registryStore.has(PRECHECK_HIGHLIGHT_ERROR_NAME)).toBe(true);
        expect(registryStore.has(PRECHECK_HIGHLIGHT_STYLE_NAME)).toBe(true);
        expect(registryStore.has(PRECHECK_HIGHLIGHT_ACTIVE_NAME)).toBe(true);
        expect(document.getElementById(PRECHECK_HIGHLIGHT_STYLE_ID)).not.toBeNull();
        expect(PRECHECK_HIGHLIGHT_STYLE_CSS).not.toMatch(/#[0-9a-fA-F]{3,8}\b/u);
        expect(PRECHECK_HIGHLIGHT_STYLE_CSS).toContain(`::highlight(${PRECHECK_HIGHLIGHT_ACTIVE_NAME}){background-color:`);
        expect(PRECHECK_HIGHLIGHT_STYLE_CSS.split(`::highlight(${PRECHECK_HIGHLIGHT_ACTIVE_NAME})`)[0]).not.toContain('background-color');

        // IME composition must suppress input checks completely
        const compStart = new document.defaultView!.Event('compositionstart');
        editor.dispatchEvent(compStart);
        expect(controller.getState().composing).toBe(true);
        expect((await controller.runNow()).composing).toBe(true);

        const composingInput = Object.assign(new document.defaultView!.Event('input'), {isComposing: true});
        editor.dispatchEvent(composingInput);
        await vi.advanceTimersByTimeAsync(300);
        expect(controller.getState().composing).toBe(true);

        editor.dispatchEvent(new document.defaultView!.Event('compositionend'));
        expect(controller.getState().composing).toBe(false);
        await vi.advanceTimersByTimeAsync(180);

        // Normal input schedules debounced check (hits ensureHighlightStyle existing style fast path)
        editor.dispatchEvent(new document.defaultView!.Event('input'));
        await vi.advanceTimersByTimeAsync(180);

        // Ignore issue & ignore word update highlights cleanly
        expect(controller.findIssueAtOffset(1)).toBe(0);
        controller.setActiveIssueIndex(-1);
        expect(registryStore.has(PRECHECK_HIGHLIGHT_ACTIVE_NAME)).toBe(false);
        controller.setActiveIssueIndex(0);
        expect(registryStore.has(PRECHECK_HIGHLIGHT_ACTIVE_NAME)).toBe(true);
        controller.setActiveIssueIndex(99); // ignored out-of-bounds
        expect(controller.getActiveIssueRect()).toEqual({left: 40, top: 60, right: 120, bottom: 80, width: 80, height: 20});

        await controller.ignoreWord('   '); // whitespace-only ignored word is a no-op
        await controller.ignoreWord('teh');
        expect(registryStore.has(PRECHECK_HIGHLIGHT_ERROR_NAME)).toBe(false);
        expect(registryStore.has(PRECHECK_HIGHLIGHT_STYLE_NAME)).toBe(true);

        const remaining = controller.getState().issues;
        for (const item of remaining) {
            await controller.ignoreIssue(item.id);
        }
        expect(controller.getState().issues).toEqual([]);
        expect(controller.getActiveIssueRect()).toBeNull(); // connected editor with zero issues
        expect(document.getElementById(PRECHECK_HIGHLIGHT_STYLE_ID)).toBeNull();

        // Style-less error-only run covers else branch on styleRanges
        const errOnlyDiv = document.createElement('div') as unknown as HTMLElement;
        errOnlyDiv.textContent = 'recieve';
        document.body.appendChild(errOnlyDiv as unknown as Node);
        controller.attach(errOnlyDiv);
        await controller.runNow();
        expect(registryStore.has(PRECHECK_HIGHLIGHT_ERROR_NAME)).toBe(true);
        expect(registryStore.has(PRECHECK_HIGHLIGHT_STYLE_NAME)).toBe(false);

        // Destroy clears everything and blocks future attaches
        controller.destroy();
        controller.destroy();
        controller.attach(editor);
        expect(controller.getActiveIssueRect()).toBeNull();
        expect(registry.delete).toHaveBeenCalledWith(PRECHECK_HIGHLIGHT_ERROR_NAME);
        expect(registry.delete).toHaveBeenCalledWith(PRECHECK_HIGHLIGHT_STYLE_NAME);
        expect(registry.delete).toHaveBeenCalledWith(PRECHECK_HIGHLIGHT_ACTIVE_NAME);
    });

    it('gracefully falls back when Range API, CSS.highlights, or textarea rect is unavailable', async () => {
        const {document} = parseHTML('<!doctype html><html><head></head><body><textarea></textarea></body></html>');
        const textarea = document.querySelector('textarea')! as unknown as HTMLTextAreaElement;
        textarea.value = 'teh quick';

        const controller = createWritingPrecheckController({
            highlightRegistry: null,
        });
        controller.attach(textarea);
        const state = await controller.runNow();
        expect(state.highlightMode).toBe('none');
        expect(state.issues).toHaveLength(1);
        expect(buildPrecheckTextRange(textarea, 0, 3)).toBeNull();

        // Fallback to editor.getBoundingClientRect when range is null
        (textarea as unknown as {getBoundingClientRect?: () => unknown}).getBoundingClientRect = () => (
            {left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30}
        );
        expect(controller.getActiveIssueRect()).toEqual({left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30});
        (textarea as unknown as {getBoundingClientRect?: () => unknown}).getBoundingClientRect = undefined;
        expect(controller.getActiveIssueRect()).toBeNull();
        controller.destroy();

        // Missing createRange API safely returns null
        const fakeEl = {tagName: 'DIV', ownerDocument: {}, childNodes: []} as unknown as HTMLElement;
        expect(buildPrecheckTextRange(fakeEl, 0, 1)).toBeNull();

        // Empty contenteditable hits defaultReadEditorText empty fallback
        const emptyContentDiv = document.createElement('div') as unknown as HTMLElement;
        document.body.appendChild(emptyContentDiv as unknown as Node);
        const emptyCtrl = createWritingPrecheckController({highlightRegistry: null});
        emptyCtrl.attach(emptyContentDiv);
        expect((await emptyCtrl.runNow()).issues).toEqual([]);
        emptyCtrl.destroy();

        // Native linkedom Range lacks setStart -> buildPrecheckTextRange safely returns null and syncHighlights skips range
        const divWithoutSetStart = document.createElement('div') as unknown as HTMLElement;
        divWithoutSetStart.textContent = 'teh';
        document.body.appendChild(divWithoutSetStart as unknown as Node);
        expect(buildPrecheckTextRange(divWithoutSetStart, 0, 3)).toBeNull();
        const noRangeCtrl = createWritingPrecheckController({
            highlightRegistry: {set: vi.fn(), delete: vi.fn(() => true)},
            createHighlight: (...r) => r,
        });
        noRangeCtrl.attach(divWithoutSetStart);
        await noRangeCtrl.runNow();
        noRangeCtrl.destroy();

        // With valid mock createRange, empty div and out-of-range return null
        installMockRange(document as unknown as Document);
        const emptyDiv = document.createElement('div') as unknown as HTMLElement;
        expect(buildPrecheckTextRange(emptyDiv, 0, 1)).toBeNull();
        emptyDiv.textContent = 'ab';
        expect(buildPrecheckTextRange(emptyDiv, 0, 50)).toBeNull();
        expect(buildPrecheckTextRange(emptyDiv, 40, 50)).toBeNull();

        // Multi-node cursor resets cleanly even when a custom engine returns unsorted issues
        const unsortedEditor = document.createElement('div') as unknown as HTMLElement;
        unsortedEditor.innerHTML = '<span>teh </span><span>x recieve</span>';
        document.body.appendChild(unsortedEditor as unknown as Node);
        const unsortedRegistry = new Map<string, unknown>();
        const unsortedCtrl = createWritingPrecheckController({
            engine: {
                getBackendId: () => 'custom-unsorted',
                setBackend: () => {},
                check: async () => ({
                    backendId: 'custom-unsorted',
                    elapsedMs: 1,
                    truncated: false,
                    issues: [
                        {
                            id: 'late',
                            start: 6,
                            end: 13,
                            matchedText: 'recieve',
                            category: 'spelling',
                            severity: 'error',
                            ruleId: 'spelling-common-typo',
                            message: 'late',
                            suggestions: [{replacement: 'receive', label: 'receive'}],
                        },
                        {
                            id: 'early',
                            start: 0,
                            end: 3,
                            matchedText: 'teh',
                            category: 'spelling',
                            severity: 'error',
                            ruleId: 'spelling-common-typo',
                            message: 'early',
                            suggestions: [{replacement: 'the', label: 'the'}],
                        },
                        {
                            id: 'oob',
                            start: 99,
                            end: 105,
                            matchedText: 'ghost',
                            category: 'spelling',
                            severity: 'error',
                            ruleId: 'spelling-common-typo',
                            message: 'oob',
                            suggestions: [],
                        },
                    ],
                }),
            },
            highlightRegistry: {
                set: (key, value) => { unsortedRegistry.set(key, value); },
                delete: key => unsortedRegistry.delete(key),
            },
            createHighlight: (...ranges) => ranges,
        });
        unsortedCtrl.attach(unsortedEditor);
        const unsortedState = await unsortedCtrl.runNow();
        expect(unsortedState.issues).toHaveLength(3);
        expect((unsortedRegistry.get(PRECHECK_HIGHLIGHT_ERROR_NAME) as unknown[]).length).toBe(2);
        unsortedCtrl.destroy();
        unsortedEditor.remove();

        // Default global CSS.highlights / Highlight missing vs present + stale async run cancellation
        vi.stubGlobal('CSS', undefined);
        vi.stubGlobal('Highlight', undefined);
        const noGlobalsDiv = document.createElement('div') as unknown as HTMLElement;
        noGlobalsDiv.textContent = 'teh';
        document.body.appendChild(noGlobalsDiv as unknown as Node);
        const noGlobalsCtrl = createWritingPrecheckController();
        noGlobalsCtrl.attach(noGlobalsDiv);
        expect((await noGlobalsCtrl.runNow()).highlightMode).toBe('none');
        noGlobalsCtrl.destroy();

        const globalMap = new Map<string, unknown>();
        vi.stubGlobal('CSS', {highlights: {set: (k: string, v: unknown) => globalMap.set(k, v), delete: (k: string) => globalMap.delete(k)}});
        vi.stubGlobal('Highlight', class FakeHighlight { constructor(public readonly r: unknown) {} });
        const withGlobalsCtrl = createWritingPrecheckController();
        withGlobalsCtrl.attach(noGlobalsDiv);
        expect((await withGlobalsCtrl.runNow()).highlightMode).toBe('css-highlights');
        expect(globalMap.has(PRECHECK_HIGHLIGHT_ERROR_NAME)).toBe(true);
        withGlobalsCtrl.destroy();

        let releaseSlow!: (value: WritingPrecheckIssue[]) => void;
        const slowEngine = createWritingPrecheckEngine({
            backend: {
                id: 'slow',
                label: 'slow',
                check: () => new Promise(resolve => { releaseSlow = resolve; }),
            },
        });
        const div2 = document.createElement('div') as unknown as HTMLElement;
        div2.textContent = 'teh';
        document.body.appendChild(div2 as unknown as Node);
        const raceCtrl = createWritingPrecheckController({engine: slowEngine});
        raceCtrl.attach(div2);
        const firstRun = raceCtrl.runNow();
        raceCtrl.detach();
        releaseSlow([]);
        await firstRun;
        raceCtrl.destroy();
    });

    it('computes viewport-safe precheck card coordinates with automatic vertical flip', () => {
        const below = computePrecheckCardPosition(
            {left: 100, top: 80, right: 160, bottom: 100, width: 60, height: 20},
            {width: 340, height: 150},
            {offsetLeft: 0, offsetTop: 0, width: 1200, height: 800},
        );
        expect(below).toEqual({left: 100, top: 112, placement: 'below'});

        const above = computePrecheckCardPosition(
            {left: 1000, top: 700, right: 1100, bottom: 720, width: 100, height: 20},
            {width: 340, height: 150},
            {offsetLeft: 0, offsetTop: 0, width: 1200, height: 800},
        );
        expect(above.placement).toBe('above');
        expect(above.left).toBe(848);
        expect(above.top).toBe(538);

        const cramped = computePrecheckCardPosition(
            {left: 0, top: 60, right: 40, bottom: 80, width: 40, height: 20},
            {width: 340, height: 200},
            {offsetLeft: 0, offsetTop: 0, width: 400, height: 180},
        );
        expect(cramped.placement).toBe('below');
        expect(cramped.left).toBe(12);
    });

    it('orchestrates accept fix, ignore actions, and AI deep polish escalation via session on textarea and contenteditable', async () => {
        const {document} = parseHTML('<!doctype html><html><body><textarea></textarea><div contenteditable="true">teh issue</div></body></html>');
        const textarea = document.querySelector('textarea')! as unknown as HTMLTextAreaElement;
        const ceDiv = document.querySelector('div')! as unknown as HTMLElement;
        textarea.value = 'Hello teh world. This is a apple.';

        const escalated: Array<{sentence: string; hints: readonly string[]}> = [];
        let allowApply = true;
        const session = createWritingPrecheckSession({
            controllerOptions: {highlightRegistry: null},
            applyText: (el, nextText) => {
                if (!allowApply) return false;
                if (el.tagName.toUpperCase() === 'TEXTAREA') (el as HTMLTextAreaElement).value = nextText;
                else el.textContent = nextText;
                return true;
            },
            onEscalateAiPolish: payload => escalated.push({sentence: payload.sentence, hints: payload.hints}),
        });

        // Contenteditable defaultReadText coverage (empty and non-empty) + openCardAtOffset when empty
        const emptyCeDiv = document.createElement('div') as unknown as HTMLElement;
        document.body.appendChild(emptyCeDiv as unknown as Node);
        session.attachEditor(emptyCeDiv);
        expect((await session.runNow()).issues).toEqual([]);
        expect(session.openCardAtOffset(0)).toBe(false);
        expect(session.escalateToAiPolish({
            id: 'x', start: 0, end: 0, matchedText: '', category: 'spelling', severity: 'error',
            ruleId: 'r', message: 'm', suggestions: [],
        })?.sentence).toBe('');

        session.attachEditor(ceDiv);
        const ceSnap = await session.runNow();
        expect(ceSnap.issues).toHaveLength(1);

        session.attachEditor(textarea);
        const snap = await session.runNow();
        expect(snap.issues).toHaveLength(2);

        expect(session.openCardAtOffset(999)).toBe(false);
        expect(session.openCardAtOffset(7)).toBe(true);
        expect(session.getSnapshot().visible).toBe(true);

        session.navigate(1);
        expect(session.getSnapshot().activeIndex).toBe(1);

        // Escalate second issue to AI deep polish
        const escalatedPayload = session.escalateToAiPolish(snap.issues[1]!);
        expect(escalatedPayload?.sentence).toBe('This is a apple.');
        expect(escalated.at(-1)?.hints.length).toBe(2);
        expect(session.getSnapshot().visible).toBe(false);

        // Re-open and accept first fix
        expect(session.openCardAtOffset(7)).toBe(true);
        allowApply = false;
        expect(await session.acceptSuggestion(snap.issues[0]!, 'the')).toBe(false);
        allowApply = true;
        expect(await session.acceptSuggestion(snap.issues[0]!, 'the')).toBe(true);
        expect(textarea.value).toBe('Hello the world. This is a apple.');

        // Accept remaining fix closes card automatically
        const remaining = session.getSnapshot().issues[0]!;
        expect(await session.acceptSuggestion(remaining, 'an apple')).toBe(true);
        expect(session.getSnapshot().visible).toBe(false);

        // Ignore actions + closeCard + detach/destroy guards
        textarea.value = 'recieve teh';
        await session.runNow();
        session.openCardAtOffset(1);
        session.closeCard();
        session.closeCard();
        await session.ignoreOnce(session.getSnapshot().issues[0]!);
        await session.ignoreWord('teh');
        expect(session.getSnapshot().issues).toEqual([]);

        session.detachEditor();
        expect(session.escalateToAiPolish(snap.issues[0]!)).toBeNull();
        expect(await session.acceptSuggestion(snap.issues[0]!, 'the')).toBe(false);

        session.destroy();
        session.destroy();
        session.attachEditor(textarea);
        await session.ignoreOnce(snap.issues[0]!);
        await session.ignoreWord('teh');
    });

    it('validates bounded precheckHints in parseWritingRequest', () => {
        const base = {
            type: 'fluentReadWriting',
            action: 'run',
            requestId: 'req-1',
            intent: 'polish',
            instruction: '',
            draft: 'Hello teh world',
            context: '',
            language: 'en',
            tone: 'auto',
        };
        const valid = parseWritingRequest({...base, precheckHints: ['  [spelling] "teh" -> "the"  ', '   ']});
        expect(valid?.precheckHints).toEqual(['[spelling] "teh" -> "the"']);

        const allBlank = parseWritingRequest({...base, precheckHints: ['   ']});
        expect(allBlank?.precheckHints).toBeUndefined();

        expect(parseWritingRequest({...base, precheckHints: 'not-array'})).toBeNull();
        expect(parseWritingRequest({...base, precheckHints: Array.from({length: 11}, () => 'x')})).toBeNull();
        expect(parseWritingRequest({...base, precheckHints: ['a'.repeat(121)]})).toBeNull();
        expect(parseWritingRequest({...base, precheckHints: ['bad\u0000char']})).toBeNull();
    });
});
