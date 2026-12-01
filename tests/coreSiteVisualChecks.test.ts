/**
 * @file tests/coreSiteVisualChecks.test.ts
 * 文件职责：验证核心站点视觉几何回归基线的纯几何检测算法、DOM 实例级 owner 计数、逐包装关系隔离、包装间两两重叠、翻译恢复周期幂等校验、核心站点清单契约及视觉基线运行器纯辅助契约。
 * 主要内容：覆盖横向溢出判定、兄弟/受保护元数据矩形重叠与逐包装 `relatedWrapperIds` 隔离、译文包装两两重叠检测、YouTube 重复 `id="content-text"` DOM 节点计数验证、`overflow:hidden|clip` 祖先裁剪判定、首轮与重译几何双校验、扩展运行时错误与外部诊断门禁，以及 `core-sites` profile 与视觉基线 CLI 纯辅助函数契约。
 * 模块边界：纯单元测试，不启动真实浏览器或发起网络请求；真实浏览器采集由 `scripts/run-core-site-visual-baseline.cjs` 负责。
 */
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {parseHTML} from 'linkedom';
import {afterEach, describe, expect, it, vi} from 'vitest';

const require = createRequire(import.meta.url);
const {
    computeRectIntersection,
    hasMeaningfulOverlap,
    evaluateHorizontalOverflow,
    evaluateWrapperGeometry,
    evaluateCycleUniqueness,
    evaluateCoreSiteVisualResult,
    collectVisualGeometrySnapshotInPage,
} = require('../scripts/site-translation/visual-baseline-checks.cjs');
const coreBaseline = require('../scripts/site-translation/core-sites-baseline.json');
const {CASES} = require('../scripts/site-translation/case-config.cjs');
const {selectedEntries} = require('../scripts/run-site-translation-matrix.cjs');
const {
    parseArgs,
    selectTargetSites,
    resolveDefaultBrowserPath,
    buildBrowserLaunchOptions,
    loadOfflineFixtures,
    createFullPageActionMessage,
    shouldDeleteProfileDir,
    isExternalDiagnosticsPassing,
} = require('../scripts/run-core-site-visual-baseline.cjs');

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('core site visual geometry & clipping baseline checks', () => {
    it('detects horizontal overflow only when scrollWidth exceeds clientWidth beyond tolerance', () => {
        expect(evaluateHorizontalOverflow({scrollWidth: 1440, clientWidth: 1440})).toMatchObject({ok: true, overflowPx: 0});
        expect(evaluateHorizontalOverflow({scrollWidth: 1442, clientWidth: 1440})).toMatchObject({ok: true, overflowPx: 2});
        expect(evaluateHorizontalOverflow({scrollWidth: 1465, clientWidth: 1440})).toMatchObject({ok: false, overflowPx: 25});
    });

    it('isolates ancestor-descendant exclusions per wrapper via relatedWrapperIds and detects wrapper-vs-wrapper overlap', () => {
        const w0Rect = {left: 100, top: 200, right: 500, bottom: 260};
        const w1Rect = {left: 100, top: 320, right: 500, bottom: 380};
        const touchingRect = {left: 100, top: 259, right: 500, bottom: 300};
        const collidingWithW1 = {left: 120, top: 330, right: 420, bottom: 370};

        expect(computeRectIntersection(w1Rect, collidingWithW1)).toEqual({width: 300, height: 40, area: 12000});
        expect(hasMeaningfulOverlap(w0Rect, touchingRect)).toBe(false);
        expect(hasMeaningfulOverlap(w1Rect, collidingWithW1)).toBe(true);
        expect(hasMeaningfulOverlap(w0Rect, {left: 0, top: 0, right: 0, bottom: 0})).toBe(false);

        // peer 是 w-0 的祖先（relatedWrapperIds: ['wrapper-0']），因此对 w-0 豁免，但与无关的 w-1 重叠必须报警
        const perWrapperIsolated = evaluateWrapperGeometry({
            overflow: {scrollWidth: 960, clientWidth: 960},
            wrappers: [
                {id: 'wrapper-0', ownerKey: 'owner-0', rect: w0Rect, clipAncestors: []},
                {id: 'wrapper-1', ownerKey: 'owner-1', rect: w1Rect, clipAncestors: []},
            ],
            peers: [
                {
                    id: 'peer-card',
                    selector: '#card-0',
                    ownerKey: 'peer-0',
                    rect: collidingWithW1,
                    relatedWrapperIds: ['wrapper-0'],
                },
            ],
            nestedWrapperCount: 0,
            duplicateOwnerCount: 0,
        });
        expect(perWrapperIsolated.ok).toBe(false);
        expect(perWrapperIsolated.overlaps).toHaveLength(1);
        expect(perWrapperIsolated.overlaps[0]).toMatchObject({
            kind: 'wrapper-peer',
            wrapperId: 'wrapper-1',
            peerId: 'peer-card',
            overlapWidth: 300,
            overlapHeight: 40,
        });

        // 两个不同宿主的译文包装自身重叠必须被 pairwise 检测捕获
        const wrapperCollision = evaluateWrapperGeometry({
            overflow: {scrollWidth: 960, clientWidth: 960},
            wrappers: [
                {id: 'wrapper-0', ownerKey: 'owner-0', rect: {left: 100, top: 200, right: 500, bottom: 270}, clipAncestors: []},
                {id: 'wrapper-1', ownerKey: 'owner-1', rect: {left: 120, top: 240, right: 480, bottom: 300}, clipAncestors: []},
            ],
            peers: [],
            nestedWrapperCount: 0,
            duplicateOwnerCount: 0,
        });
        expect(wrapperCollision.ok).toBe(false);
        expect(wrapperCollision.overlaps).toHaveLength(1);
        expect(wrapperCollision.overlaps[0]).toMatchObject({
            kind: 'wrapper-wrapper',
            wrapperId: 'wrapper-0',
            peerId: 'wrapper-1',
            overlapWidth: 360,
            overlapHeight: 30,
        });
    });

    it('keys ownerCounts by DOM Element identity so YouTube duplicate id="content-text" comments do not false-positive', () => {
        const dom = parseHTML(`<!doctype html><html><body>
            <section id="comments">
                <ytd-comment-view-model>
                    <div id="content-text">First comment<span class="fluent-read-bilingual-content">第一条译文</span></div>
                </ytd-comment-view-model>
                <ytd-comment-renderer>
                    <div id="content-text">Second reply<span class="fluent-read-bilingual-content">第二条译文</span></div>
                </ytd-comment-renderer>
            </section>
            <div id="movie_player">Player</div>
        </body></html>`) as unknown as {document: Document; window: Window & Record<string, unknown>};

        const rects = new Map<Element, {left: number; top: number; right: number; bottom: number; width: number; height: number}>();
        const wrappers = [...dom.document.querySelectorAll('.fluent-read-bilingual-content')];
        rects.set(wrappers[0]!, {left: 0, top: 100, right: 400, bottom: 140, width: 400, height: 40});
        rects.set(wrappers[1]!, {left: 0, top: 200, right: 400, bottom: 240, width: 400, height: 40});
        rects.set(dom.document.getElementById('movie_player')!, {left: 0, top: 0, right: 400, bottom: 80, width: 400, height: 80});

        for (const [el, rect] of rects.entries()) {
            (el as HTMLElement).getBoundingClientRect = () => rect as DOMRect;
        }
        Object.defineProperty(dom.document.documentElement, 'scrollWidth', {value: 1440, configurable: true});
        Object.defineProperty(dom.document.documentElement, 'clientWidth', {value: 1440, configurable: true});
        Object.defineProperty(dom.window, 'innerWidth', {value: 1440, configurable: true});
        Object.defineProperty(dom.window, 'innerHeight', {value: 900, configurable: true});
        dom.window.getComputedStyle = () => ({overflowX: 'visible', overflowY: 'visible', display: 'block', visibility: 'visible'}) as CSSStyleDeclaration;
        vi.stubGlobal('document', dom.document);
        vi.stubGlobal('window', dom.window);

        const snapshot = collectVisualGeometrySnapshotInPage({protectedSelectors: ['#movie_player']});
        expect(snapshot.wrappers).toHaveLength(2);
        expect(snapshot.wrappers[0].ownerKey).not.toBe(snapshot.wrappers[1].ownerKey);
        expect(snapshot.duplicateOwnerCount).toBe(0);
        expect(snapshot.nestedWrapperCount).toBe(0);
        expect(snapshot.peers[0].relatedWrapperIds).toEqual([]);
        expect(evaluateWrapperGeometry(snapshot).ok).toBe(true);
    });

    it('detects wrappers clipped by overflow:hidden or overflow:clip ancestors and respects axis flags', () => {
        const wrapperRect = {left: 100, top: 200, right: 520, bottom: 310};
        const unclipped = evaluateWrapperGeometry({
            overflow: {scrollWidth: 1440, clientWidth: 1440},
            wrappers: [{
                id: 'w-0',
                ownerKey: 'card-1',
                rect: wrapperRect,
                clipAncestors: [{
                    selector: '.card',
                    overflowX: 'hidden',
                    overflowY: 'visible',
                    clipX: true,
                    clipY: false,
                    rect: {left: 90, top: 220, right: 530, bottom: 280},
                }],
            }],
            peers: [],
        });
        expect(unclipped.ok).toBe(true);
        expect(unclipped.clippedWrappers).toEqual([]);

        const clipped = evaluateWrapperGeometry({
            overflow: {scrollWidth: 1440, clientWidth: 1440},
            wrappers: [{
                id: 'w-0',
                ownerKey: 'card-1',
                rect: wrapperRect,
                clipAncestors: [{
                    selector: '.comment-box',
                    overflowX: 'hidden',
                    overflowY: 'hidden',
                    clipX: true,
                    clipY: true,
                    rect: {left: 90, top: 200, right: 500, bottom: 290},
                }],
            }],
            peers: [],
            nestedWrapperCount: 1,
            duplicateOwnerCount: 2,
        });
        expect(clipped.ok).toBe(false);
        expect(clipped.clippedWrappers).toHaveLength(1);
        expect(clipped.clippedWrappers[0].clippedPx).toMatchObject({right: 20, bottom: 20});
        expect(clipped.violations).toEqual(expect.arrayContaining([
            'clipped-wrappers:1',
            'nested-wrappers:1',
            'duplicate-owner-wrappers:2',
        ]));
    });

    it('enforces translate -> restore -> retranslate uniqueness and protected outerHTML hash stability', () => {
        const hashes = {'#code': 'a1b2c3d4', '#meta': 'deadbeef'};
        const passing = evaluateCycleUniqueness({
            before: {protectedHashes: hashes},
            afterFirstTranslate: {wrapperCount: 4, nestedWrapperCount: 0, duplicateOwnerCount: 0, protectedHashes: {...hashes}},
            afterRestore: {wrapperCount: 0, protectedHashes: {...hashes}},
            afterRetranslate: {wrapperCount: 4, nestedWrapperCount: 0, duplicateOwnerCount: 0, protectedHashes: {...hashes}},
            minWrappers: 4,
        });
        expect(passing.ok).toBe(true);
        expect(passing.violations).toEqual([]);

        const failing = evaluateCycleUniqueness({
            before: {protectedHashes: hashes},
            afterFirstTranslate: {wrapperCount: 3, nestedWrapperCount: 1, duplicateOwnerCount: 0, protectedHashes: {...hashes}},
            afterRestore: {wrapperCount: 1, protectedHashes: {...hashes, '#code': 'mutated0'}},
            afterRetranslate: {wrapperCount: 5, nestedWrapperCount: 0, duplicateOwnerCount: 1, protectedHashes: {...hashes}},
            minWrappers: 4,
        });
        expect(failing.ok).toBe(false);
        expect(failing.violations).toEqual(expect.arrayContaining([
            'first-translate-wrapper-count-low:3<4',
            'restore-left-wrappers:1',
            'retranslate-wrapper-drift:5!=3',
            'nested-wrappers-detected',
            'duplicate-owner-wrappers-detected',
            'protected-html-mutated:afterRestore:#code',
        ]));
    });

    it('gates site visual results on round-1 geometry, round-2 retranslate geometry, and zero runtime errors', () => {
        const passed = evaluateCoreSiteVisualResult({
            runtimeErrors: [],
            viewports: [
                {
                    name: 'desktop',
                    geometry: {ok: true, violations: []},
                    retranslateGeometry: {ok: true, violations: []},
                    cycle: {ok: true, violations: []},
                },
                {
                    name: 'narrow',
                    geometry: {ok: true, violations: []},
                    retranslateGeometry: {ok: true, violations: []},
                    cycle: {ok: true, violations: []},
                },
            ],
        });
        expect(passed.ok).toBe(true);

        const failed = evaluateCoreSiteVisualResult({
            runtimeErrors: [{surface: 'service-worker', level: 'warning', message: '[FluentRead] unexpected warn'}],
            viewports: [
                {
                    name: 'desktop',
                    geometry: {ok: false, violations: ['horizontal-overflow:14px']},
                    retranslateGeometry: {ok: false, violations: ['clipped-wrappers:1']},
                    cycle: {ok: true, violations: []},
                },
            ],
        });
        expect(failed.ok).toBe(false);
        expect(failed.violations).toEqual([
            'extension-runtime-errors:1',
            'desktop:horizontal-overflow:14px',
            'desktop:retranslate:clipped-wrappers:1',
        ]);
    });
});

describe('core-sites baseline manifest, matrix profile, and runner contracts', () => {
    it('registers X, GitHub, YouTube, and arXiv with valid offline fixtures, desktop+narrow viewports, and live case IDs', () => {
        expect(coreBaseline.sites.map((site: {id: string}) => site.id)).toEqual(['x', 'github', 'youtube', 'arxiv']);
        expect(coreBaseline.viewports).toEqual([
            {name: 'desktop', width: 1440, height: 900},
            {name: 'narrow', width: 960, height: 900},
        ]);
        for (const site of coreBaseline.sites) {
            expect(existsSync(resolve(process.cwd(), site.fixtureFile)), site.fixtureFile).toBe(true);
            expect(CASES[site.liveCaseId], site.liveCaseId).toBeDefined();
            expect(site.requiredSelectors.length).toBeGreaterThanOrEqual(3);
            expect(site.protectedSelectors.length).toBeGreaterThanOrEqual(5);
        }
    });

    it('supports --profile core-sites in run-site-translation-matrix.cjs', () => {
        const entries = Object.entries(CASES);
        const selected = selectedEntries({profile: 'core-sites', cases: [], includeQuarantine: false}, entries);
        expect(selected.map(([id]: [string]) => id)).toEqual([
            'x-nasa-public-post',
            'github-project-pr',
            'youtube-search-results',
            'ar5iv-2106-03753',
        ]);
        expect(() => selectedEntries({profile: 'unknown-profile', cases: []}, entries)).toThrow(/Unknown profile/);
    });

    it('validates visual baseline runner pure helpers, browser launch options, real contextMenuTranslate actions, and profile retention', () => {
        expect(parseArgs(['--list']).list).toBe(true);
        expect(parseArgs(['--sites', 'x,arxiv']).sites).toEqual(['x', 'arxiv']);
        expect(selectTargetSites(['x', 'arxiv']).map((s: {id: string}) => s.id)).toEqual(['x', 'arxiv']);
        expect(() => selectTargetSites(['nonexistent'])).toThrow(/未知核心站点/);
        expect(() => parseArgs(['--live'])).toThrow(/--allow-network/);
        expect(parseArgs(['--live', '--allow-network'])).toMatchObject({live: true, allowNetwork: true});

        expect(resolveDefaultBrowserPath(null, (p: string) => p.includes('Chrome'), ['/missing/Edge', '/app/Chrome'])).toBe('/app/Chrome');
        expect(() => resolveDefaultBrowserPath('/missing/browser', () => false)).toThrow(/浏览器不存在/);

        const launchOptions = buildBrowserLaunchOptions({
            chromium: {},
            profileDir: '/tmp/profile',
            browserPath: '/app/Edge',
            extensionDir: '/repo/.output/chrome-mv3',
            background: true,
            timeout: 30000,
        });
        expect(launchOptions).toMatchObject({
            profileDir: '/tmp/profile',
            browserPath: '/app/Edge',
            headless: false,
            background: true,
            viewport: {name: 'desktop', width: 1440, height: 900},
            browserArgs: [
                '--disable-extensions-except=/repo/.output/chrome-mv3',
                '--load-extension=/repo/.output/chrome-mv3',
            ],
        });

        expect(createFullPageActionMessage('fullPage')).toEqual({type: 'contextMenuTranslate', action: 'fullPage'});
        expect(createFullPageActionMessage('restore')).toEqual({type: 'contextMenuTranslate', action: 'restore'});
        expect(() => createFullPageActionMessage('toggle')).toThrow(/不支持/);

        expect(shouldDeleteProfileDir({launchAttempted: false, launchSucceeded: false, closeSucceeded: false})).toBe(true);
        expect(shouldDeleteProfileDir({launchAttempted: true, launchSucceeded: false, closeSucceeded: false})).toBe(false);
        expect(shouldDeleteProfileDir({launchAttempted: true, launchSucceeded: true, closeSucceeded: false})).toBe(false);
        expect(shouldDeleteProfileDir({launchAttempted: true, launchSucceeded: true, closeSucceeded: true})).toBe(true);

        expect(isExternalDiagnosticsPassing(null)).toBe(true);
        expect(isExternalDiagnosticsPassing({ok: true, errors: []})).toBe(true);
        expect(isExternalDiagnosticsPassing({ok: false})).toBe(false);
        expect(isExternalDiagnosticsPassing({ok: true, ownWarnings: [{message: 'warn'}]})).toBe(false);

        const fixtures = loadOfflineFixtures(coreBaseline.sites);
        expect(fixtures.size).toBe(4);
        for (const site of coreBaseline.sites) {
            expect(fixtures.get(site.fixtureUrl)).toContain('<!doctype html>');
        }
    });
});
