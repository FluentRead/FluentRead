/**
 * @file tests/compactControlBilingualFallback.test.ts
 * 文件职责：验证双语模式下紧凑单译文回退、双语提交后的紧裁切降级与交互控件原文提示在 state、displayMode、renderer 与 runtime 中的生命周期闭环。
 * 主要内容：用 linkedom 页面与可控翻译服务驱动真实 runtime/renderer/state/displayMode；紧凑判定与紧裁切检测替换为可控替身，原文提示浮层以透传真实实现的
 * 间谍观测登记与清理。覆盖渲染前降级、显示模式往返（含显式快捷方案与顶部条强制切换）、个人校订式原位重绘、批次后置降级与重绘失败回退、
 * 控件原文读取、换代/恢复/丢弃注销、首次翻译、重复触发与恢复原文后的零残留监听。
 * 模块边界：判定算法与浮层显示细节分别由核心 layout 与 compactOriginalTooltip 测试覆盖，这里只验证接线与生命周期。
 */
import {parseHTML} from 'linkedom';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const harness = vi.hoisted(() => ({
    requests: vi.fn<(origins: readonly string[]) => Promise<string[]>>(async (origins) => origins.map((origin) => `译:${origin}`)),
    compactIds: new Set<string>(),
    tightClip: vi.fn<(owner: HTMLElement, measurements?: unknown) => boolean>(() => false),
    tooltip: {
        register: vi.fn<(owner: HTMLElement, read: () => string | null) => void>(),
        unregister: vi.fn<(owner: HTMLElement) => void>(),
        hide: vi.fn<(owner?: HTMLElement) => void>(),
        cleanup: vi.fn<() => void>(),
    },
    config: {
        on: true,
        personalCorrectionsEnabled: false,
        pageTitleTranslationEnabled: false,
        service: 'bilibili',
        hoverTranslationService: '',
        model: {} as Record<string, string>,
        customModel: {} as Record<string, string>,
        modelThinking: {} as Record<string, Record<string, boolean>>,
        from: 'auto',
        to: 'zh-Hans',
        excludedLanguages: [] as string[],
        useCache: false,
        enableAIContext: false,
        enableAIMultiSegment: false,
        aiMultiSegmentMaxSegments: 8,
        aiMultiSegmentMaxCharacters: 2_000,
        nativeBatchTranslationEnabled: {} as Record<string, boolean>,
        display: 1,
        style: 0,
        longParagraphLineBreakEnabled: false,
        translationBeforeOriginal: false,
        fullPageTranslationMode: 'all' as 'viewport' | 'all',
        translationScope: 'content' as 'content' | 'all',
        eagerTranslationCharacters: 0,
        maxConcurrentTranslations: 4,
    },
}));

vi.mock('@/src/services/config/store', () => ({config: harness.config}));
vi.mock('@/src/features/full-page-translation/content/configCheck', () => ({checkConfig: () => true}));
vi.mock('@/src/features/full-page-translation/ui/modalProgressHint', () => ({syncModalTranslationHint: vi.fn()}));
vi.mock('@/src/services/translation/languagePreflight', () => ({shouldSkipTranslationWithEvidence: vi.fn(async () => false)}));
vi.mock('@/src/services/translation/client', () => ({
    translateText: vi.fn(async (origin: string) => (await harness.requests([origin]))[0]!),
    translateTextBatch: vi.fn((origins: readonly string[]) => harness.requests(origins)),
}));
// 透传真实浮层实现，同时记录登记/注销/清理调用。
vi.mock('@/src/features/full-page-translation/content/compactOriginalTooltip', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/src/features/full-page-translation/content/compactOriginalTooltip')>();
    harness.tooltip.register.mockImplementation(actual.registerCompactOriginalTooltip);
    harness.tooltip.unregister.mockImplementation(actual.unregisterCompactOriginalTooltip);
    harness.tooltip.hide.mockImplementation(actual.hideCompactOriginalTooltip);
    harness.tooltip.cleanup.mockImplementation(actual.cleanupCompactOriginalTooltip);
    return {
        registerCompactOriginalTooltip: harness.tooltip.register,
        unregisterCompactOriginalTooltip: harness.tooltip.unregister,
        hideCompactOriginalTooltip: harness.tooltip.hide,
        cleanupCompactOriginalTooltip: harness.tooltip.cleanup,
    };
});
vi.mock('@/src/core/translation/public', async (importOriginal) => ({
    ...await importOriginal<typeof import('@/src/core/translation/public')>(),
    isCompactSingleTranslationCandidate: (element: Element) => harness.compactIds.has(element.id),
    hasTightBilingualClip: harness.tightClip,
}));

import {applyTranslationsToSnapshot, collectLiveTranslationTextSlots, createTranslationSourceSnapshot,
    getCurrentTranslationCore} from '@/src/core/translation/public';
import {autoTranslateEnglishPage, restoreOriginalContent, translateTarget} from '@/src/features/full-page-translation/content/runtime';
import {appendBilingualTranslation, appendSingleTranslationSlots, runAfterBilingualRenderCommit,
    withBilingualRenderCommitBatch} from '@/src/features/full-page-translation/content/renderer';
import {reconcileTightBilingualClip, refreshTranslationPresentation, resolveCandidateDisplayMode, syncCompactOriginalTooltip,
    syncPageTranslationDisplayMode, syncTranslationDisplayMode} from '@/src/features/full-page-translation/content/displayMode';
import {beginTranslation, createBilingualTranslationReplay, discardTranslation, getTranslationState, markTranslationComplete,
    markTranslationError, restoreAllTranslations, restoreTranslation, setBilingualContent, setCompactSingle, setControlValueApplied,
    setLiveTranslationSourceSnapshot, setRenderedStyleAttribute, setSingleTextSlotHosts, setTextSlotsApplied,
    type BilingualTranslationReplay} from '@/src/features/full-page-translation/content/state';
import {captureFullPageTranslationConfig} from '@/src/features/full-page-translation/content/translationRequest';

const tooltip = harness.tooltip;
const layout = {tightClip: harness.tightClip};
const resetSpies = () => { Object.values(tooltip).forEach(spy => spy.mockClear()); harness.tightClip.mockReset().mockReturnValue(false); };

let document: Document;
beforeEach(() => {
    document = parseHTML('<html><head></head><body><main></main></body></html>').document;
    const realm = document.defaultView as unknown as Record<string, unknown>;
    for (const name of ['Node', 'Element', 'HTMLElement', 'MutationObserver', 'ShadowRoot']) vi.stubGlobal(name, realm[name]);
    vi.stubGlobal('document', document); vi.stubGlobal('window', document.defaultView);
    vi.stubGlobal('location', {href: 'https://example.com/app'});
    resetSpies();
});
afterEach(() => {restoreAllTranslations(); vi.unstubAllGlobals();});

/** 按 runtime 提交顺序构造已提交译文；compact 时与紧凑单译文渲染路径一致（单译文槽 + 双语重放）。 */
function committed(options: {mode?: 'bilingual' | 'single'; compact?: boolean; html?: string; replay?: Partial<BilingualTranslationReplay>} = {}) {
    const mode = options.compact ? 'single' : options.mode ?? 'bilingual';
    const owner = document.createElement('a'); owner.setAttribute('href', 'https://example.com/settings');
    owner.innerHTML = options.html ?? 'Account  settings';
    document.querySelector('main')!.appendChild(owner);
    const sourceHTML = owner.innerHTML;
    const core = getCurrentTranslationCore();
    const parts = collectLiveTranslationTextSlots(owner, core.shouldStayOriginal);
    const sources = parts.map(part => part.source), translations = sources.map((_, index) => `译文${index + 1}`);
    const attempt = beginTranslation(owner, mode, 'content', false, sources.join(' '), parts.map(part => part.node), false, 'frozen')!;
    if (options.compact) setCompactSingle(owner);
    const replay = {...createBilingualTranslationReplay(sources, translations, {sourceLanguage: 'en', targetLanguage: 'zh-Hans',
        service: 'microsoft', style: 0, translationBeforeOriginal: false}), ...options.replay};
    expect(markTranslationComplete(owner, attempt.state, attempt.generation, false)).toBe(true);
    if (mode === 'bilingual') {
        const snapshot = createTranslationSourceSnapshot(owner, core.shouldStayOriginal);
        const content = appendBilingualTranslation(owner, applyTranslationsToSnapshot(snapshot, translations),
            {...replay, sourceSkeleton: snapshot.clone});
        setBilingualContent(owner, content, replay);
    } else {
        setLiveTranslationSourceSnapshot(owner, parts.map(part => part.node));
        setSingleTextSlotHosts(owner, appendSingleTranslationSlots(owner, parts.map((part, index) => ({node: part.node,
            text: `${part.prefix}${translations[index]}${part.suffix}`})), replay));
        attempt.state.bilingualReplay = replay;
    }
    setRenderedStyleAttribute(owner);
    return {owner, state: attempt.state, sourceHTML, nodes: parts.map(part => part.node)};
}

function controlCommitted(label = '  Save\u3000 changes ') {
    const button = document.createElement('button'); button.textContent = label;
    document.querySelector('main')!.appendChild(button);
    const text = button.firstChild as Text;
    const attempt = beginTranslation(button, 'bilingual', 'control', false, label.trim(), [text])!;
    expect(markTranslationComplete(button, attempt.state, attempt.generation, false)).toBe(true);
    setLiveTranslationSourceSnapshot(button, [text]);
    text.nodeValue = '保存更改';
    setTextSlotsApplied(button, [text]);
    return {button, state: attempt.state, text};
}

const lastReaderOf = (owner: HTMLElement) => {
    const call = [...tooltip.register.mock.calls].reverse().find(([registered]) => registered === owner);
    expect(call).toBeDefined();
    return call![1];
};

describe('双语模式紧凑单译文', () => {
    it('页面显示在双语与仅译文间切换时始终保持单译文槽，并按请求模式登记/注销原文提示', () => {
        const {owner, state, nodes, sourceHTML} = committed({compact: true});
        const hosts = state.singleTextSlotHosts;
        expect(state.mode).toBe('single'); expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();

        expect(syncTranslationDisplayMode(owner, state, 1)).toBe(false);
        expect(state.mode).toBe('single'); expect(state.singleTextSlotHosts).toBe(hosts);
        expect(lastReaderOf(owner)()).toBe('Account settings');

        expect(syncTranslationDisplayMode(owner, state, 0)).toBe(false);
        expect(tooltip.unregister).toHaveBeenLastCalledWith(owner);
        expect(state.singleTextSlotHosts).toBe(hosts);

        syncPageTranslationDisplayMode(1);
        expect(state.mode).toBe('single'); expect(tooltip.register).toHaveBeenCalledTimes(2);
        expect(nodes.every(node => owner.contains(node))).toBe(true);
        expect(restoreTranslation(owner)).toBe(true);
        expect(owner.innerHTML).toBe(sourceHTML); expect(tooltip.unregister).toHaveBeenLastCalledWith(owner);
    });

    it('显式快捷方案冻结双语请求：仅译文页面与顶部条强制切换分别保留与撤下原文提示，后续非强制同步不回弹', () => {
        const {owner, state} = committed({compact: true, replay: {displayModeOverridden: true}});
        expect(syncTranslationDisplayMode(owner, state, 0)).toBe(false);
        expect(tooltip.register).toHaveBeenCalledTimes(1); expect(tooltip.unregister).not.toHaveBeenCalled();
        expect(syncTranslationDisplayMode(owner, state, 0, false, undefined, true)).toBe(false);
        expect(tooltip.unregister).toHaveBeenCalledWith(owner); expect(state.mode).toBe('single');
        tooltip.register.mockClear(); tooltip.unregister.mockClear();
        // 顶部条切到仅译文后，全局字体对齐或顺序同步（非强制）必须维持仅译文、不得重新登记原文提示。
        expect(syncTranslationDisplayMode(owner, state, 1, true, false, false)).toBe(true);
        expect(tooltip.register).not.toHaveBeenCalled();
        expect(tooltip.unregister).toHaveBeenCalledWith(owner);
        // 顶部条再次切回双语后，后续非强制同步保持双语提示登记。
        tooltip.register.mockClear(); tooltip.unregister.mockClear();
        expect(syncTranslationDisplayMode(owner, state, 1, false, undefined, true)).toBe(false);
        expect(tooltip.register).toHaveBeenCalledTimes(1);
        expect(syncTranslationDisplayMode(owner, state, 0, false, true, false)).toBe(true);
        expect(tooltip.unregister).not.toHaveBeenCalled();
    });

    it('从仅译文切到双语时重新评估紧凑候选：命中则零重排保留单译文槽并立即登记提示，未命中则转双语', () => {
        const compact = committed({mode: 'single', html: '<span><em>Auto</em>complete</span>'});
        compact.owner.id = 'single-to-compact';
        const plain = committed({mode: 'single', html: 'Regular paragraph text.'});
        plain.owner.id = 'single-to-plain';
        const detached = committed({mode: 'single', html: 'Detached label'});
        detached.owner.id = 'detached-single';
        detached.owner.remove();
        harness.compactIds = new Set(['single-to-compact', 'detached-single']);
        const compactHosts = compact.state.singleTextSlotHosts;

        expect(syncTranslationDisplayMode(compact.owner, compact.state, 1)).toBe(false);
        expect(compact.state.compactSingle).toBe(true);
        expect(compact.state.mode).toBe('single');
        expect(compact.state.singleTextSlotHosts).toBe(compactHosts);
        expect(compact.owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(lastReaderOf(compact.owner)()).toBe('Autocomplete');

        expect(syncTranslationDisplayMode(plain.owner, plain.state, 1)).toBe(true);
        expect(plain.state.compactSingle).toBeUndefined();
        expect(plain.state.mode).toBe('bilingual');
        expect(plain.owner.querySelector('.fluent-read-bilingual-content')).not.toBeNull();

        expect(syncTranslationDisplayMode(detached.owner, detached.state, 1)).toBe(false);
        expect(detached.state.compactSingle).toBeUndefined();
    });

    it('上下顺序与字体刷新沿用单译文槽，个人校订式原位重绘只收起浮层不注销提示', () => {
        const {owner, state} = committed({compact: true});
        expect(syncTranslationDisplayMode(owner, state, 1, false, true)).toBe(true);
        expect(state.bilingualReplay!.translationBeforeOriginal).toBe(true);
        const previousHosts = state.singleTextSlotHosts;
        expect(syncTranslationDisplayMode(owner, state, 1, true)).toBe(true);
        expect(state.singleTextSlotHosts).not.toBe(previousHosts); expect(state.mode).toBe('single');
        tooltip.unregister.mockClear();
        state.bilingualReplay = {...state.bilingualReplay!, translations: ['新译文']};
        expect(refreshTranslationPresentation(owner, state)).toBe(true);
        expect(tooltip.hide).toHaveBeenCalledWith(owner); expect(tooltip.unregister).not.toHaveBeenCalled();
        expect(owner.querySelector('.fluent-read-single-slot')!.getAttribute('aria-label')).toContain('新译文');
    });

    it('原文读取保留行内拼接与受保护行内标记，跳过非单译文扩展工件与脚本/SVG，空原文或换代返回 null', () => {
        const {owner, state, nodes} = committed({compact: true, html: 'Sign\u3000\n in'});
        syncCompactOriginalTooltip(owner, 'bilingual');
        const read = lastReaderOf(owner);
        expect(read()).toBe('Sign in');
        nodes[0]!.nodeValue = ' \u3000 ';
        expect(read()).toBeNull();
        restoreTranslation(owner);
        expect(read()).toBeNull();
        const next = beginTranslation(owner, 'single', 'content', false, 'Sign in')!;
        expect(next.state).not.toBe(state); expect(read()).toBeNull();

        for (const [html, expected] of [
            ['<em>Auto</em>complete', 'Autocomplete'],
            ['Pull <em>request</em>s', 'Pull requests'],
            ['Save <b>3</b> items', 'Save 3 items'],
            ['Create <code>PR</code>', 'Create PR'],
            ['<svg><title>Star icon</title></svg><!-- hint --><span>Star</span>', 'Star'],
        ] as const) {
            const sample = committed({compact: true, html});
            const loading = document.createElement('span');
            loading.className = 'fluent-read-loading';
            loading.setAttribute('data-fr-translation-owned', 'true');
            loading.textContent = 'loading';
            sample.owner.appendChild(loading);
            syncCompactOriginalTooltip(sample.owner, 'bilingual');
            expect(lastReaderOf(sample.owner)()).toBe(expected);
        }
    });

    it('换代时注销旧提示；加载、失败、已脱离或非紧凑正文一律注销', () => {
        const {owner} = committed();
        syncCompactOriginalTooltip(owner, 'bilingual');
        expect(tooltip.register).not.toHaveBeenCalled(); expect(tooltip.unregister).toHaveBeenLastCalledWith(owner);
        const loose = document.createElement('p');
        syncCompactOriginalTooltip(loose, 'bilingual');
        expect(tooltip.unregister).toHaveBeenLastCalledWith(loose);

        const control = controlCommitted();
        tooltip.unregister.mockClear();
        const failed = document.createElement('button'); failed.textContent = 'Retry';
        document.body.appendChild(failed);
        const attempt = beginTranslation(failed, 'bilingual', 'control', false, 'Retry')!;
        syncCompactOriginalTooltip(failed, 'bilingual');
        expect(markTranslationError(failed, attempt.state, attempt.generation, false)).toBe(true);
        syncCompactOriginalTooltip(failed, 'bilingual');
        expect(tooltip.unregister).toHaveBeenCalledTimes(2);
        control.button.remove();
        syncCompactOriginalTooltip(control.button, 'bilingual');
        expect(tooltip.unregister).toHaveBeenLastCalledWith(control.button);
        document.body.appendChild(control.button);
        expect(beginTranslation(control.button, 'bilingual', 'control', false, 'Save changes')).not.toBeNull();
        expect(tooltip.unregister).toHaveBeenLastCalledWith(control.button);
        discardTranslation(failed, getTranslationState(failed)!);
        expect(tooltip.unregister).toHaveBeenLastCalledWith(failed);
    });
});

describe('渲染前紧凑单译文判定', () => {
    it('仅双语请求中的整块正文候选按核心判定降级，合成段、手动分块、控件与仅译文请求保持原模式', () => {
        const label = document.createElement('div'); label.id = 'tab'; label.textContent = 'Settings';
        const plain = document.createElement('div'); plain.id = 'plain'; plain.textContent = 'Overview';
        document.querySelector('main')!.append(label, plain);
        harness.compactIds = new Set(['tab']);
        const text = label.firstChild as Text;
        expect(resolveCandidateDisplayMode({element: label, kind: 'content', reason: 'test'}, 'bilingual')).toBe('single');
        expect(resolveCandidateDisplayMode({element: plain, kind: 'content', reason: 'test'}, 'bilingual')).toBe('bilingual');
        expect(resolveCandidateDisplayMode({element: label, kind: 'content', reason: 'test'}, 'single')).toBe('single');
        expect(resolveCandidateDisplayMode({element: label, kind: 'control', reason: 'test'}, 'bilingual')).toBe('bilingual');
        expect(resolveCandidateDisplayMode({element: label, kind: 'content', reason: 'test', nodes: [text]}, 'bilingual')).toBe('bilingual');
        expect(resolveCandidateDisplayMode({element: label, kind: 'content', reason: 'test', manualChunk: true}, 'bilingual')).toBe('bilingual');
    });
});

describe('交互控件原文提示', () => {
    it('显示切换不改写控件文字，只按请求模式登记读取翻译前原值的提示，并保留行内拆分与受保护标记', () => {
        const {button, state, text} = controlCommitted();
        expect(syncTranslationDisplayMode(button, state, 1)).toBe(false);
        expect(text.nodeValue).toBe('保存更改');
        expect(lastReaderOf(button)()).toBe('Save changes');
        expect(syncTranslationDisplayMode(button, state, 0)).toBe(false);
        expect(tooltip.unregister).toHaveBeenLastCalledWith(button);
        state.originalTextValues = [{node: text, value: '\u3000 '}];
        syncCompactOriginalTooltip(button, 'bilingual');
        expect(lastReaderOf(button)()).toBeNull();
        // 控件内包含行内拆分节点与未改写的受保护行内数字/代码时保持原始词间拼接。
        const richButton = document.createElement('button');
        richButton.innerHTML = '<em>Auto</em>complete <b>3</b> <code>PR</code>';
        document.querySelector('main')!.appendChild(richButton);
        const emText = richButton.querySelector('em')!.firstChild as Text;
        const tailText = richButton.childNodes[1] as Text;
        const richAttempt = beginTranslation(richButton, 'bilingual', 'control', false, 'Autocomplete 3 PR', [emText, tailText])!;
        expect(markTranslationComplete(richButton, richAttempt.state, richAttempt.generation, false)).toBe(true);
        setLiveTranslationSourceSnapshot(richButton, [emText, tailText]);
        emText.nodeValue = '自动';
        tailText.nodeValue = '补全 ';
        setTextSlotsApplied(richButton, [emText, tailText]);
        syncCompactOriginalTooltip(richButton, 'bilingual');
        expect(lastReaderOf(richButton)()).toBe('Autocomplete 3 PR');
        // 宿主清空子节点时回退 originalTextValues。
        richButton.innerHTML = '';
        expect(lastReaderOf(richButton)()).toBe('Autocomplete');

        restoreAllTranslations();
        expect(text.nodeValue).toBe('\u3000 ');
        expect(tooltip.cleanup).toHaveBeenCalled(); expect(getTranslationState(button)).toBeUndefined();
    });

    it('按钮型 input 读取属性原值，无 Text 槽的控件回退请求原文', () => {
        const input = document.createElement('input'); input.setAttribute('type', 'submit'); input.setAttribute('value', 'Send  now');
        document.querySelector('main')!.appendChild(input);
        const attempt = beginTranslation(input, 'bilingual', 'control', false, 'Send now')!;
        expect(attempt.state.controlValue?.original).toBe('Send  now');
        expect(markTranslationComplete(input, attempt.state, attempt.generation, false)).toBe(true);
        input.setAttribute('value', '立即发送'); setControlValueApplied(input, '立即发送');
        expect(syncTranslationDisplayMode(input, attempt.state, 1)).toBe(false);
        expect(lastReaderOf(input)()).toBe('Send now');

        const icon = document.createElement('button'); icon.innerHTML = '<img alt="">';
        document.querySelector('main')!.appendChild(icon);
        const iconAttempt = beginTranslation(icon, 'bilingual', 'control', false, ' Close\u3000dialog ')!;
        expect(markTranslationComplete(icon, iconAttempt.state, iconAttempt.generation, false)).toBe(true);
        syncCompactOriginalTooltip(icon, 'bilingual');
        expect(lastReaderOf(icon)()).toBe('Close dialog');
    });

    it('普通双语正文切换不触碰原文提示', () => {
        const {owner, state} = committed();
        expect(syncTranslationDisplayMode(owner, state, 0)).toBe(true);
        expect(syncTranslationDisplayMode(owner, state, 1)).toBe(true);
        expect(tooltip.register).not.toHaveBeenCalled(); expect(tooltip.unregister).not.toHaveBeenCalled();
    });
});

describe('双语提交后的紧裁切降级', () => {
    it('仍被紧裁切的双语工件原位改用紧凑单译文，释放双语容器并保留恢复能力', () => {
        const {owner, state, nodes, sourceHTML} = committed();
        const generation = state.generation, controller = state.controller;
        layout.tightClip.mockReturnValue(true);
        const measurements = {style: vi.fn(), rect: vi.fn()};
        expect(reconcileTightBilingualClip(owner, measurements as never)).toBe(true);
        expect(layout.tightClip).toHaveBeenCalledWith(owner, measurements);
        expect(state.compactSingle).toBe(true); expect(state.mode).toBe('single');
        expect(owner.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(owner.querySelector('.fluent-read-single-slot')).not.toBeNull();
        expect(state.generation).toBe(generation); expect(state.controller).toBe(controller);
        expect(lastReaderOf(owner)()).toBe('Account settings');
        expect(reconcileTightBilingualClip(owner)).toBe(false);
        expect(restoreTranslation(owner)).toBe(true); expect(owner.innerHTML).toBe(sourceHTML);
        expect(nodes.every(node => owner.contains(node))).toBe(true);
    });

    it('显式快捷方案的双语结果降级后仍登记提示；不满足前置条件时不检测裁切', () => {
        const overridden = committed({replay: {displayModeOverridden: true}});
        layout.tightClip.mockReturnValue(true);
        expect(reconcileTightBilingualClip(overridden.owner)).toBe(true);
        expect(overridden.state.mode).toBe('single'); expect(lastReaderOf(overridden.owner)()).toBe('Account settings');

        layout.tightClip.mockClear();
        const orphan = document.createElement('a');
        expect(reconcileTightBilingualClip(orphan)).toBe(false);
        const single = committed({mode: 'single'});
        expect(reconcileTightBilingualClip(single.owner)).toBe(false);
        const loading = document.createElement('p'); loading.textContent = 'Pending text';
        document.body.appendChild(loading); beginTranslation(loading, 'bilingual');
        expect(reconcileTightBilingualClip(loading)).toBe(false);
        const control = controlCommitted();
        expect(reconcileTightBilingualClip(control.button)).toBe(false);
        const noReplay = committed();
        noReplay.state.bilingualReplay = undefined;
        expect(reconcileTightBilingualClip(noReplay.owner)).toBe(false);
        const flagged = committed(); flagged.state.compactSingle = true;
        expect(reconcileTightBilingualClip(flagged.owner)).toBe(false);
        const detached = committed(); detached.owner.remove();
        expect(reconcileTightBilingualClip(detached.owner)).toBe(false);
        expect(layout.tightClip).not.toHaveBeenCalled();
        const fits = committed(); layout.tightClip.mockReturnValue(false);
        expect(reconcileTightBilingualClip(fits.owner)).toBe(false);
        expect(fits.state.compactSingle).toBeUndefined(); expect(fits.state.mode).toBe('bilingual');
    });

    it('宿主已改写双语工件导致无法重绘时撤销标记并保持现有工件', () => {
        const {owner, state} = committed();
        state.bilingualContent!.textContent = '宿主改写';
        layout.tightClip.mockReturnValue(true);
        expect(reconcileTightBilingualClip(owner)).toBe(false);
        expect(state.compactSingle).toBeUndefined(); expect(state.mode).toBe('bilingual');
        expect(tooltip.register).not.toHaveBeenCalled(); expect(tooltip.unregister).not.toHaveBeenCalled();
    });

    it('整页切回双语时在同批截断复核与隔离之后才检测紧裁切并降级', () => {
        const first = committed(), second = committed({html: 'Billing'});
        syncPageTranslationDisplayMode(0);
        expect(first.state.mode).toBe('single'); expect(layout.tightClip).not.toHaveBeenCalled();
        const order: string[] = [];
        layout.tightClip.mockImplementation((owner) => {
            order.push(`clip:${owner.textContent}`);
            return owner === second.owner;
        });
        syncPageTranslationDisplayMode(1);
        expect(order).toHaveLength(2);
        expect(first.state.mode).toBe('bilingual'); expect(first.state.compactSingle).toBeUndefined();
        expect(second.state.mode).toBe('single'); expect(second.state.compactSingle).toBe(true);
        expect(lastReaderOf(second.owner)()).toBe('Billing');
    });

    it('批次后置回调在嵌套批次结束后统一执行，无批次时立即执行', () => {
        const calls: string[] = [];
        runAfterBilingualRenderCommit(() => calls.push('immediate'));
        expect(calls).toEqual(['immediate']);
        const result = withBilingualRenderCommitBatch(() => {
            runAfterBilingualRenderCommit(() => calls.push('outer'));
            withBilingualRenderCommitBatch(() => runAfterBilingualRenderCommit(() => calls.push('nested')));
            calls.push('body');
            return 'done';
        });
        expect(result).toBe('done');
        expect(calls).toEqual(['immediate', 'body', 'outer', 'nested']);
        withBilingualRenderCommitBatch(() => undefined);
        runAfterBilingualRenderCommit(() => calls.push('after'));
        expect(calls.at(-1)).toBe('after');
    });
});

const PAGE = `<!doctype html><html><head><title>App</title></head><body><main>
<div id="tab">Account settings</div>
<p id="body">FluentRead keeps the original paragraph and adds the translation below it for comfortable reading.</p>
<p id="clipped">Billing overview</p>
<button id="save" type="button">Save changes</button>
</main></body></html>`;

function setupDom() {
    const {document, window} = parseHTML(PAGE);
    window.setTimeout = globalThis.setTimeout.bind(globalThis);
    window.clearTimeout = globalThis.clearTimeout.bind(globalThis);
    Object.assign(globalThis, {
        window, document, Node: window.Node, Element: window.Element, HTMLElement: window.HTMLElement,
        Text: window.Text, DOMParser: window.DOMParser, location: new URL('https://example.com/app'),
    });
    Object.defineProperty(window, 'innerHeight', {value: 900, configurable: true});
    window.getComputedStyle = ((element: Element) => ({
        display: ['main', 'div', 'p', 'body', 'html'].includes(element.localName) ? 'block' : element.localName === 'button' ? 'inline-block' : 'inline',
        visibility: 'visible', opacity: '1', whiteSpace: 'normal', position: 'static', overflow: 'visible',
        overflowX: 'visible', overflowY: 'visible', maxHeight: 'none', height: 'auto', webkitLineClamp: 'none',
        fontFamily: 'sans-serif', color: 'rgb(0, 0, 0)', getPropertyValue: () => '',
    }) as unknown as CSSStyleDeclaration) as typeof window.getComputedStyle;
    const rect = {top: 100, bottom: 140, left: 10, right: 500, width: 490, height: 40};
    (window.HTMLElement.prototype as unknown as {getClientRects: () => unknown[]}).getClientRects = () => [rect];
    (window.HTMLElement.prototype as unknown as {getBoundingClientRect: () => typeof rect}).getBoundingClientRect = () => rect;
    class ImmediateIO {
        private readonly observed = new Set<Element>();
        constructor(private readonly callback: IntersectionObserverCallback) {}
        observe(element: Element) {
            this.observed.add(element);
            queueMicrotask(() => {
                if (this.observed.has(element)) this.callback([{target: element, isIntersecting: true, intersectionRatio: 1} as IntersectionObserverEntry], this as unknown as IntersectionObserver);
            });
        }
        unobserve(element: Element) { this.observed.delete(element); }
        disconnect() { this.observed.clear(); }
    }
    class SilentMO { observe() {} disconnect() {} takeRecords(): MutationRecord[] { return []; } }
    Object.assign(globalThis, {IntersectionObserver: ImmediateIO, MutationObserver: SilentMO});
    Object.assign(window, {IntersectionObserver: ImmediateIO, MutationObserver: SilentMO});
    return document;
}

const readerFor = lastReaderOf;

describe('runtime 紧凑单译文与原文提示接线', () => {
    beforeEach(() => {
        harness.requests.mockClear();
        harness.compactIds = new Set(['tab']);
        harness.config.display = 1;
        resetSpies();
        harness.tightClip.mockImplementation((owner) => owner.id === 'clipped');
    });
    afterEach(() => { restoreOriginalContent(); vi.restoreAllMocks(); });


    it('全文双语：紧凑短标签渲染前改用单译文槽，被紧裁切的双语提交原位降级，模式切换与恢复闭环', async () => {
        const document = setupDom();
        const addListener = vi.spyOn(document, 'addEventListener'), removeListener = vi.spyOn(document, 'removeEventListener');
        const tab = document.getElementById('tab')!, body = document.getElementById('body')!;
        const clipped = document.getElementById('clipped')!;
        const original = document.querySelector('main')!.innerHTML;
        autoTranslateEnglishPage();
        await vi.waitFor(() => {
            expect(getTranslationState(tab)?.phase).toBe('translated');
            expect(getTranslationState(body)?.phase).toBe('translated');
            expect(getTranslationState(clipped)?.compactSingle).toBe(true);
            expect(getTranslationState(document.getElementById('save')!)?.phase).toBe('translated');
        }, {timeout: 2000});

        expect(getTranslationState(tab)!.compactSingle).toBe(true);
        expect(tab.querySelector('.fluent-read-single-slot')!.getAttribute('aria-label')).toBe('译:Account settings');
        expect(tab.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(readerFor(tab)()).toBe('Account settings');
        expect(body.querySelector('.fluent-read-bilingual-content')!.textContent).toContain('译:FluentRead');
        expect(getTranslationState(body)!.compactSingle).toBeUndefined();
        expect(clipped.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(clipped.querySelector('.fluent-read-single-slot')).not.toBeNull();
        expect(readerFor(clipped)()).toBe('Billing overview');
        expect(harness.tooltip.register.mock.calls.some(([owner]) => owner === body)).toBe(false);
        const save = document.getElementById('save')!;
        expect(getTranslationState(save)!.kind).toBe('control');
        expect(readerFor(save)()).toBe('Save changes');

        syncPageTranslationDisplayMode(0);
        expect(harness.tooltip.unregister).toHaveBeenCalledWith(tab);
        expect(harness.tooltip.unregister).toHaveBeenCalledWith(save);
        expect(save.textContent).toBe('译:Save changes');
        expect(getTranslationState(tab)!.mode).toBe('single'); expect(getTranslationState(body)!.mode).toBe('single');
        const registrations = harness.tooltip.register.mock.calls.length;
        syncPageTranslationDisplayMode(1);
        expect(getTranslationState(tab)!.mode).toBe('single'); expect(getTranslationState(body)!.mode).toBe('bilingual');
        expect(harness.tooltip.register.mock.calls.length).toBeGreaterThan(registrations);

        const requests = harness.requests.mock.calls.length;
        expect((await translateTarget({element: tab, kind: 'content', reason: 'test'}, 'bilingual', true)).status).toBe('committed');
        expect(harness.requests.mock.calls.length).toBe(requests);

        restoreOriginalContent();
        expect(document.querySelector('main')!.innerHTML).toBe(original);
        expect(harness.tooltip.cleanup).toHaveBeenCalled();
        expect(getTranslationState(tab)).toBeUndefined();
        // 原文提示的委托监听随恢复原文全部卸载，不残留浮层宿主。
        const delegated = addListener.mock.calls.filter(([type]) => type === 'pointerover');
        expect(delegated.length).toBeGreaterThan(0);
        delegated.forEach(([type, handler]) => expect(removeListener).toHaveBeenCalledWith(type, handler));
        expect(document.getElementById('fluent-read-original-tooltip-container')).toBeNull();
    });

    it('悬浮翻译：控件按页面显示登记原文提示，显式仅译文快捷方案不登记；仅译文请求不做紧凑判定', async () => {
        const document = setupDom();
        const save = document.getElementById('save')!, tab = document.getElementById('tab')!;
        expect((await translateTarget({element: save, kind: 'control', reason: 'test'}, 'bilingual', false)).status).toBe('committed');
        expect(save.textContent).toBe('译:Save changes');
        expect(readerFor(save)()).toBe('Save changes');

        harness.tooltip.register.mockClear(); harness.tooltip.unregister.mockClear();
        const explicit = {...captureFullPageTranslationConfig(), displayMode: 'single' as const, displayModeOverridden: true as const};
        const restored = await translateTarget({element: save, kind: 'control', reason: 'test'}, 'single', false, undefined, explicit);
        expect(restored.status).toBe('committed');
        expect(harness.tooltip.register).not.toHaveBeenCalled();
        expect(harness.tooltip.unregister).toHaveBeenCalledWith(save);
        // 后续非强制全局同步（如字体对齐/顺序变化）不得用全局双语配置覆盖控件的显式仅译文请求。
        harness.tooltip.register.mockClear(); harness.tooltip.unregister.mockClear();
        syncPageTranslationDisplayMode(1, false, true, false);
        expect(harness.tooltip.register).not.toHaveBeenCalled();
        expect(harness.tooltip.unregister).toHaveBeenCalledWith(save);
        // 顶部条强制切到双语后，登记原文提示并在后续非强制同步中保持双语覆盖。
        harness.tooltip.register.mockClear(); harness.tooltip.unregister.mockClear();
        syncPageTranslationDisplayMode(1, false, false, true);
        expect(harness.tooltip.register).toHaveBeenCalledTimes(1);
        expect(readerFor(save)()).toBe('Save changes');
        harness.tooltip.register.mockClear(); harness.tooltip.unregister.mockClear();
        syncPageTranslationDisplayMode(0, false, true, false);
        expect(harness.tooltip.unregister).not.toHaveBeenCalled();

        harness.config.display = 0;
        expect((await translateTarget({element: tab, kind: 'content', reason: 'test'}, 'single', false)).status).toBe('committed');
        expect(getTranslationState(tab)!.mode).toBe('single');
        expect(getTranslationState(tab)!.compactSingle).toBeUndefined();
        expect(harness.tooltip.register.mock.calls.some(([owner]) => owner === tab)).toBe(false);

        harness.config.display = 1;
        syncPageTranslationDisplayMode(1);
        expect(getTranslationState(tab)!.compactSingle).toBe(true);
        expect(getTranslationState(tab)!.mode).toBe('single');
        expect(tab.querySelector('.fluent-read-bilingual-content')).toBeNull();
        expect(readerFor(tab)()).toBe('Account settings');

        // 显式覆盖且无 requestedDisplayMode 时，compactSingle 保留请求的 bilingual 语义 (displayMode.ts:313)
        const tabState = getTranslationState(tab)!;
        tabState.requestedDisplayMode = undefined;
        tabState.bilingualReplay!.displayModeOverridden = true;
        harness.tooltip.register.mockClear();
        syncPageTranslationDisplayMode(0);
        expect(harness.tooltip.register).toHaveBeenCalledWith(tab, expect.any(Function));

        // P2-10: syncPageTranslationDisplayMode(refresh=true) 若 prepareTranslationDisplayMode 返回 null，回滚 compactSingle 标记
        tabState.compactSingle = undefined;
        tabState.bilingualReplay!.displayModeOverridden = false;
        tabState.bilingualReplay!.sources = ['Mismatched source'];
        harness.compactIds.add(tab.id);
        syncPageTranslationDisplayMode(1, undefined, true);
        expect(tabState.compactSingle).toBeUndefined();
    });
});
