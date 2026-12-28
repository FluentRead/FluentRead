/**
 * @file tests/coreEngineAuditRegressions.test.ts
 * 文件职责：集中验证 Wave 1 核心翻译引擎与站点适配审计修复的回归契约与性能边界。
 * 主要内容：覆盖 CORE-01 liveData ReDoS 线性解析、CORE-02 builtinSiteRulePack 深冻结、CORE-12 decorated observedAttributes 合并、CORE-13 xGifLabel 同步读缓存、CORE-15 visual 分词器缓存与窗口早停、CORE-38 declarative 命名空间选择器、CORE-39 dom foreign parents 缓存、CORE-41 resultValidation 单次语言识别复用及 CORE-03 keywords 惰性 Map 与 informationHighlight 动态导入回退。
 * 模块边界：纯本地单测，不发起网络请求或修改宿主仓库文件。
 */
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {isNonTranslatableLiveData} from '@/src/core/translation/liveData';
import {createDeclarativeAdapter} from '@/src/core/translation/adapters/declarative';
import {createSynchronousDomReadCache, isForeignTranslationBoundary, withSynchronousDomReadCache} from '@/src/core/translation/dom';
import {isClearlyWrongLanguageResponse} from '@/src/core/translation/resultValidation';
import {resolveVisualTranslationRange} from '@/src/core/translation/visual';
import {hasTightBilingualClip} from '@/src/core/translation/layout';
import {createTranslationLayoutMeasurements} from '@/src/core/translation/layoutMeasurements';
import {builtinSiteRulePack} from '@/src/core/site-adaptation/catalog';
import {composeSiteAdaptersForUrl, getSiteAdapterAttributeFilter} from '@/src/core/site-adaptation/compiler';
import {isXGifLabel} from '@/src/core/site-adaptation/xGifLabel';
import {facebookEveryNativeElement} from '@/src/core/site-adaptation/facebookPublicPostDialogLabel';
import {createInformationHighlightContentRuntime} from '@/src/app/content/informationHighlight';
import {DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES} from '@/src/core/config/informationHighlight';
import * as identifyModule from '@/src/core/language/identify';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('CORE-01 liveData linear duration parsing', () => {
    it('rejects adversarial ReDoS inputs in linear time (<5ms)', () => {
        const inputs = [
            `${'1s  '.repeat(30)}!`,
            `${'1s '.repeat(30)}!`,
            `${'1s,1s,'.repeat(20)}!`,
            `${'1 1 1 1s '.repeat(14)}!`,
        ];
        for (const input of inputs) {
            const start = performance.now();
            expect(isNonTranslatableLiveData(input), input).toBe(false);
            expect(performance.now() - start, input).toBeLessThan(5);
        }
    });

    it('preserves positive and negative duration cases', () => {
        for (const match of ['5 minutes', 'in 5 minutes', '1s, 2m ago', '1sago', '1s,', '1小时30分钟前', '2 天后', '1s，2s']) {
            expect(isNonTranslatableLiveData(match), match).toBe(true);
        }
        for (const miss of ['in', 'The task takes 5 minutes', '1s foo', '1s, foo']) {
            expect(isNonTranslatableLiveData(miss), miss).toBe(false);
        }
    });
});

describe('CORE-02 builtinSiteRulePack deep freeze', () => {
    it('deeply freezes nested rules and profiles', () => {
        expect(Object.isFrozen(builtinSiteRulePack)).toBe(true);
        expect(Object.isFrozen(builtinSiteRulePack.rules)).toBe(true);
        expect(Object.isFrozen(builtinSiteRulePack.rules[0])).toBe(true);
        expect(Object.isFrozen(builtinSiteRulePack.rules[0]!.match)).toBe(true);
        expect(Object.isFrozen(builtinSiteRulePack.rules[0]!.match.hosts)).toBe(true);
    });
});

describe('CORE-12 decorated builtin observedAttributes', () => {
    it('merges extra attributes into observedAttributes for decorated x-protected-chrome when base is enumerable and preserves null for :has()', () => {
        const settings = {enabled: true, disabledRuleIds: [], custom: {version: 1 as const, rules: []}};
        const realX = composeSiteAdaptersForUrl(builtinSiteRulePack, settings, new URL('https://x.com/home'))
            .find(adapter => adapter.id === 'x-protected-chrome')!;
        expect(realX.observedAttributes).toBeNull();

        const enumerablePack = {
            version: 1 as const,
            rules: [{
                id: 'x-protected-chrome',
                name: 'X chrome enumerable',
                match: {hosts: ['x.com']},
                mode: 'augment' as const,
                protect: ['[data-foo]'],
            }],
        };
        const decorated = composeSiteAdaptersForUrl(enumerablePack, settings, new URL('https://x.com/home'))[0]!;
        const filter = getSiteAdapterAttributeFilter([decorated], [], false);
        expect(filter).toEqual(expect.arrayContaining([
            'class', 'data-foo', 'data-fr-translation-owned', 'dir', 'data-testid', 'href', 'alt', 'data-post-avatar', 'role', 'data-base-ui-tooltip-trigger',
        ]));
    });
});

describe('CORE-13 xGifLabel synchronous read cache', () => {
    it('memoizes repeated isXGifLabel lookups inside active DomReadCache', () => {
        const {document} = parseHTML(
            '<html><body><main><article><div id="p"><video src="https://video.twimg.com/tweet_video/1.mp4" poster="https://pbs.twimg.com/tweet_video_thumb/1.jpg"></video><div data-slot="xds-context-menu-trigger"><div id="lbl" class="bg-black-80 text-on-color text-subtext3 font-bold">GIF</div></div></div></article></main></body></html>',
        );
        const label = document.getElementById('lbl')!;
        const matchesSpy = vi.spyOn(label, 'matches');
        const cache = createSynchronousDomReadCache();
        withSynchronousDomReadCache(cache, () => {
            expect(isXGifLabel(label)).toBe(true);
            const firstCalls = matchesSpy.mock.calls.length;
            expect(isXGifLabel(label)).toBe(true);
            expect(matchesSpy.mock.calls.length).toBe(firstCalls);
        });
    });
});

describe('CORE-14 shared parent boxMetrics in hasTightBilingualClip', () => {
    it('reads clientHeight/scrollHeight once across 20 sibling candidates sharing a clipped parent', () => {
        const {document, window} = parseHTML(`<html><body><div id="wrap">${'<span>Hello world text.</span>'.repeat(20)}</div></body></html>`);
        const wrap = document.getElementById('wrap')!;
        let reads = 0;
        Object.defineProperties(wrap, {
            clientHeight: {configurable: true, get() { reads += 1; return 20; }},
            scrollHeight: {configurable: true, get() { reads += 1; return 40; }},
        });
        Object.defineProperty(window, 'getComputedStyle', {
            configurable: true,
            value: (el: Element) => ({
                display: el === wrap ? 'block' : 'inline',
                position: 'static',
                overflow: el === wrap ? 'hidden' : 'visible',
                overflowY: el === wrap ? 'hidden' : 'visible',
                overflowX: 'visible',
                height: el === wrap ? '20px' : 'auto',
                lineHeight: '20px',
                fontSize: '14px',
                paddingTop: '0px',
                paddingBottom: '0px',
                webkitLineClamp: 'none',
                getPropertyValue: (name: string) => name === 'overflow-y' && el === wrap ? 'hidden' : '',
            }),
        });
        const measurements = createTranslationLayoutMeasurements();
        for (const span of wrap.querySelectorAll('span')) {
            Object.defineProperties(span, {
                clientHeight: {configurable: true, value: 18},
                scrollHeight: {configurable: true, value: 18},
            });
            expect(hasTightBilingualClip(span as HTMLElement, measurements)).toBe(true);
        }
        expect(reads).toBe(2);
    });
});

describe('CORE-13 facebookEveryNativeElement bounds and owned skip', () => {
    it('skips owned subtrees with siblings and enforces maxNodes limit', () => {
        const {document} = parseHTML(
            '<html><body><div id="root"><span data-fr-translation-owned="true"><b>skip</b></span><span id="ok">keep</span></div></body></html>',
        );
        const root = document.getElementById('root')!;
        const seen: string[] = [];
        expect(facebookEveryNativeElement(root, (el) => { seen.push(el.id || el.localName); return true; })).toBe(true);
        expect(seen).toEqual(['root', 'ok']);
        expect(facebookEveryNativeElement(root, () => true, false, 1)).toBe(false);
    });
});

describe('CORE-15 visual Segmenter caching and early window stop', () => {
    it('constructs sentence and word Intl.Segmenter at most once across repeated refinements', () => {
        const RealSegmenter = Intl.Segmenter;
        const counts: Record<string, number> = {sentence: 0, word: 0};
        const TrackedSegmenter = class extends RealSegmenter {
            constructor(locale?: string | string[], options?: Intl.SegmenterOptions) {
                super(locale, options);
                const g = options?.granularity ?? 'grapheme';
                counts[g] = (counts[g] ?? 0) + 1;
            }
        };
        vi.stubGlobal('Intl', {...Intl, Segmenter: TrackedSegmenter});
        const longSentence = 'Longsentenceword '.repeat(200);
        const text = `${'Short sentence one. '.repeat(300)}${longSentence}`;
        const {document} = parseHTML(`<html><body><div id="host">${text}</div></body></html>`);
        const host = document.getElementById('host')!;
        const textNode = host.firstChild as Text;
        document.caretPositionFromPoint = () => ({offsetNode: textNode, offset: 100}) as unknown as CaretPosition;
        const candidate = {element: host, kind: 'content' as const, reason: 'generic-readable-block'};
        resolveVisualTranslationRange(candidate, document, 10, 10);
        resolveVisualTranslationRange(candidate, document, 10, 10);
        expect(counts.sentence).toBe(1);
    });
});

describe('CORE-38 declarative parseRightmostHint namespace and malformed safety', () => {
    it('handles CSS namespace selectors and malformed compound parts without throwing', () => {
        const {document} = parseHTML('<html><body><div id="root"><a href="/">Link</a></div></body></html>');
        const link = document.querySelector('a')!;
        const adapter = createDeclarativeAdapter({
            id: 'ns-test',
            hosts: ['example.test'],
            targets: [{
                selector: [
                    'a[xml|lang="en"]',
                    '[|lang="en"]',
                    'svg|a',
                    '*|a',
                    '|a',
                    'a.123bad',
                    'a#',
                    'a[bad selector]',
                    'a:123',
                    'a$',
                ],
                reason: 'ns',
            }],
        });
        expect(() => adapter.decide(link, {url: new URL('https://example.test/')})).not.toThrow();
    });
});

describe('CORE-39 dom documentForeignParents cache', () => {
    it('collects foreign wrapper parents in one pass without calling element.matches(:has(...))', () => {
        const {document} = parseHTML(
            '<html><body><div id="host"><span class="immersive-translate-target-wrapper">译</span></div><div id="clean"><span>plain</span></div></body></html>',
        );
        const host = document.getElementById('host')!;
        const clean = document.getElementById('clean')!;
        const matchesSpy = vi.spyOn(clean, 'matches');
        const cache = createSynchronousDomReadCache(true);
        withSynchronousDomReadCache(cache, () => {
            expect(isForeignTranslationBoundary(host)).toBe(true);
            expect(isForeignTranslationBoundary(clean)).toBe(false);
            expect(isForeignTranslationBoundary(clean)).toBe(false);
        });
        expect(matchesSpy).not.toHaveBeenCalled();
    });

    it('caches detached elements via getElementsByClassName fallback when :has() is unsupported inside allowDocumentWideScans cache', () => {
        const {document} = parseHTML('<html><body></body></html>');
        const detachedHost = document.createElement('div');
        const wrapper = document.createElement('span');
        wrapper.className = 'immersive-translate-target-wrapper';
        detachedHost.appendChild(wrapper);
        const detachedClean = document.createElement('div');
        detachedClean.appendChild(document.createElement('span'));
        vi.spyOn(detachedHost, 'matches').mockImplementation(() => {
            throw new Error(':has() unsupported');
        });
        const cache = createSynchronousDomReadCache(true);
        withSynchronousDomReadCache(cache, () => {
            expect(isForeignTranslationBoundary(detachedHost)).toBe(true);
            expect(isForeignTranslationBoundary(detachedClean)).toBe(false);
            expect(isForeignTranslationBoundary(detachedHost)).toBe(true);
        });
        expect(cache.foreignBoundaries?.get(detachedHost)).toBe(true);
        expect(cache.foreignBoundaries?.get(detachedClean)).toBe(false);
    });
});

describe('CORE-41 resultValidation reuses origin language identification', () => {
    it('calls identifyTextLanguage(origin) at most once when both Latin prose and residue checks inspect origin', () => {
        const spy = vi.spyOn(identifyModule, 'identifyTextLanguage');
        const origin = 'The distributed consensus protocol coordinates state machine replication across geographically dispersed validator nodes reliably.';
        const result = '的 distributed consensus protocol coordinates state machine replication across geographically dispersed validator nodes reliably.';
        isClearlyWrongLanguageResponse(origin, result, 'zh-CN');
        const originCalls = spy.mock.calls.filter(([text]) => text === origin).length;
        expect(originCalls).toBeLessThanOrEqual(1);
    });
});

describe('CORE-03 lazy informationHighlight dynamic import edge cases', () => {
    it('emits idle on unmount before load and ignores late resolution after abort', async () => {
        const {document, window} = parseHTML('<html><body><p>Hello world paragraph.</p></body></html>');
        const view = new Proxy(window, {
            get(target, key) {
                if (key === 'CSS') return {highlights: new Map()};
                if (key === 'Highlight') return Set;
                return Reflect.get(target, key);
            },
        });
        Object.defineProperty(document, 'defaultView', {value: view});
        const notice = vi.fn();
        const runtime = createInformationHighlightContentRuntime({
            document,
            preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, enabled: false},
            notice,
        });
        const abort = new AbortController();
        runtime.mount(abort.signal, () => true);
        expect(runtime.setEnabled(true).phase).toBe('analyzing');
        expect(runtime.retry().phase).toBe('analyzing');
        // Unmount before dynamic import resolves
        runtime.unmount();
        await Promise.resolve();
        await Promise.resolve();
        expect(runtime.getState().phase).toBe('idle');

        // Direct setEnabled(true) on unsupported env returns unsupported without hotkey notice
        const unsup = parseHTML('<html><body><p>No highlight API.</p></body></html>');
        const unsupView = new Proxy(unsup.window, {get(target, key) { return key === 'CSS' ? undefined : Reflect.get(target, key); }});
        Object.defineProperty(unsup.document, 'defaultView', {value: unsupView});
        const unsupNotice = vi.fn();
        const unsupRuntime = createInformationHighlightContentRuntime({
            document: unsup.document,
            preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, enabled: false},
            notice: unsupNotice,
        });
        unsupRuntime.mount(new AbortController().signal, () => true);
        expect(unsupRuntime.setEnabled(true).phase).toBe('unsupported');
        expect(unsupNotice).not.toHaveBeenCalled();
        unsupRuntime.unmount();

        // Turn off while loading keeps controller disabled once resolved
        const cancelCtrl = new AbortController();
        runtime.mount(cancelCtrl.signal, () => true);
        expect(runtime.setEnabled(true).phase).toBe('analyzing');
        expect(runtime.setEnabled(false).phase).toBe('idle');
        await Promise.resolve();
        await Promise.resolve();
        expect(runtime.getState().enabled).toBe(false);
        runtime.unmount();
    });

    it('reports INFORMATION_HIGHLIGHT_LOAD_FAILED and notifies error when dynamic import rejects', async () => {
        vi.resetModules();
        vi.doMock('@/src/features/information-highlight/public', () => {
            throw new Error('chunk load failed');
        });
        try {
            const {createInformationHighlightContentRuntime: createFreshRuntime} = await import('@/src/app/content/informationHighlight');
            const {document, window} = parseHTML('<html><body><p>Hello world.</p></body></html>');
            const view = new Proxy(window, {
                get(target, key) {
                    if (key === 'CSS') return {highlights: new Map()};
                    if (key === 'Highlight') return Set;
                    return Reflect.get(target, key);
                },
            });
            Object.defineProperty(document, 'defaultView', {value: view});
            const notice = vi.fn();
            const runtime = createFreshRuntime({
                document,
                preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, hotkeyEnabled: true, hotkey: 'Alt+H'},
                notice,
            });
            runtime.mount(new AbortController().signal, () => true);
            const event = new window.Event('keydown', {bubbles: true, cancelable: true}) as KeyboardEvent;
            Object.assign(event, {key: 'h', code: 'KeyH', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, repeat: false});
            Object.defineProperty(event, 'isTrusted', {value: true});
            document.dispatchEvent(event);
            await vi.waitFor(() => {
                expect(runtime.getState()).toMatchObject({enabled: false, phase: 'error', errorCode: 'INFORMATION_HIGHLIGHT_LOAD_FAILED'});
            });
            expect(notice).toHaveBeenCalledWith('error');
            runtime.unmount();

            // 卸载前触发的动态 import reject 应在 unmount 后被静默忽略，且无 announce 时不弹错误通知
            notice.mockClear();
            const silentRuntime = createFreshRuntime({
                document,
                preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, enabled: false},
                notice,
            });
            silentRuntime.mount(new AbortController().signal, () => true);
            silentRuntime.setEnabled(true);
            await vi.waitFor(() => expect(silentRuntime.getState()).toMatchObject({phase: 'error', errorCode: 'INFORMATION_HIGHLIGHT_LOAD_FAILED'}));
            expect(notice).not.toHaveBeenCalled();
            silentRuntime.unmount();

            const abortedRuntime = createFreshRuntime({
                document,
                preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, enabled: false},
                notice,
            });
            abortedRuntime.mount(new AbortController().signal, () => true);
            abortedRuntime.setEnabled(true);
            abortedRuntime.unmount();
            await new Promise(resolve => setTimeout(resolve, 10));
            expect(abortedRuntime.getState().phase).toBe('idle');
            expect(notice).not.toHaveBeenCalled();

            // 覆盖 changed() 收到 unsupported 状态时，announce=true 通知 'unsupported'，announce=false 静默
            vi.doUnmock('@/src/features/information-highlight/public');
            vi.resetModules();
            let emitChanged: ((s: Record<string, unknown>) => void) | undefined;
            vi.doMock('@/src/features/information-highlight/public', () => ({
                installInformationHighlight: (_doc: unknown, _pref: unknown, opts: {changed: (s: Record<string, unknown>) => void}) => {
                    emitChanged = opts.changed;
                    return {
                        setEnabled: () => ({enabled: false, phase: 'unsupported', sessionId: '0', processedParagraphs: 0, queuedParagraphs: 0, highlightedSpans: 0, mode: 'keyword'}),
                        retry: () => ({enabled: false, phase: 'idle', sessionId: '0', processedParagraphs: 0, queuedParagraphs: 0, highlightedSpans: 0, mode: 'keyword'}),
                        getState: () => ({enabled: false, phase: 'unsupported', sessionId: '0', processedParagraphs: 0, queuedParagraphs: 0, highlightedSpans: 0, mode: 'keyword'}),
                        updatePreferences: () => undefined,
                        setVisualHidden: () => undefined,
                        dispose: () => undefined,
                    };
                },
            }));
            const {createInformationHighlightContentRuntime: createChangedRuntime} = await import('@/src/app/content/informationHighlight');
            notice.mockClear();
            const rt = createChangedRuntime({
                document,
                preferences: {...DEFAULT_INFORMATION_HIGHLIGHT_PREFERENCES, hotkeyEnabled: true, hotkey: 'Alt+H'},
                notice,
            });
            rt.mount(new AbortController().signal, () => true);
            const hk = new window.Event('keydown', {bubbles: true, cancelable: true}) as KeyboardEvent;
            Object.assign(hk, {key: 'h', code: 'KeyH', altKey: true, ctrlKey: false, shiftKey: false, metaKey: false, repeat: false});
            Object.defineProperty(hk, 'isTrusted', {value: true});
            document.dispatchEvent(hk);
            await vi.waitFor(() => expect(emitChanged).toBeDefined());
            emitChanged!({enabled: false, phase: 'unsupported', sessionId: '0', processedParagraphs: 0, queuedParagraphs: 0, highlightedSpans: 0, mode: 'keyword'});
            expect(notice).toHaveBeenCalledWith('unsupported');
            // 再次收到错误状态但 announce 已消费，不再重复通知
            notice.mockClear();
            emitChanged!({enabled: false, phase: 'error', sessionId: '0', processedParagraphs: 0, queuedParagraphs: 0, highlightedSpans: 0, mode: 'keyword'});
            expect(notice).not.toHaveBeenCalled();
            rt.unmount();
        } finally {
            vi.doUnmock('@/src/features/information-highlight/public');
            vi.resetModules();
        }
    });
});
