/**
 * @file tests/coreSiteVisualChecks.test.ts
 * 文件职责：验证核心站点视觉几何回归基线的纯几何检测算法、翻译恢复周期幂等校验、核心站点清单契约及矩阵 `--profile core-sites` 解析逻辑。
 * 主要内容：覆盖横向溢出判定、兄弟/受保护元数据矩形重叠判定（含容差与祖先排除）、`overflow:hidden|clip` 祖先裁剪判定、嵌套与重复包装告警、受保护子树哈希漂移检测、扩展运行时错误门禁，以及 `core-sites` profile 与视觉基线 CLI 参数校验。
 * 模块边界：纯单元测试，不启动真实浏览器或发起网络请求；真实浏览器采集由 `scripts/run-core-site-visual-baseline.cjs` 负责。
 */
import {existsSync} from 'node:fs';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';

const require = createRequire(import.meta.url);
const {
    computeRectIntersection,
    hasMeaningfulOverlap,
    evaluateHorizontalOverflow,
    evaluateWrapperGeometry,
    evaluateCycleUniqueness,
    evaluateCoreSiteVisualResult,
} = require('../scripts/site-translation/visual-baseline-checks.cjs');
const coreBaseline = require('../scripts/site-translation/core-sites-baseline.json');
const {CASES} = require('../scripts/site-translation/case-config.cjs');
const {selectedEntries} = require('../scripts/run-site-translation-matrix.cjs');
const {parseArgs, selectTargetSites} = require('../scripts/run-core-site-visual-baseline.cjs');

describe('core site visual geometry & clipping baseline checks', () => {
    it('detects horizontal overflow only when scrollWidth exceeds clientWidth beyond tolerance', () => {
        expect(evaluateHorizontalOverflow({scrollWidth: 1440, clientWidth: 1440})).toMatchObject({ok: true, overflowPx: 0});
        expect(evaluateHorizontalOverflow({scrollWidth: 1442, clientWidth: 1440})).toMatchObject({ok: true, overflowPx: 2});
        expect(evaluateHorizontalOverflow({scrollWidth: 1465, clientWidth: 1440})).toMatchObject({ok: false, overflowPx: 25});
    });

    it('detects meaningful sibling/metadata overlap while ignoring sub-tolerance touch and ancestor-descendant pairs', () => {
        const wrapperRect = {left: 100, top: 200, right: 500, bottom: 260};
        const touchingRect = {left: 100, top: 259, right: 500, bottom: 300};
        const overlappingRect = {left: 120, top: 230, right: 320, bottom: 280};

        expect(computeRectIntersection(wrapperRect, overlappingRect)).toEqual({width: 200, height: 30, area: 6000});
        expect(hasMeaningfulOverlap(wrapperRect, touchingRect)).toBe(false);
        expect(hasMeaningfulOverlap(wrapperRect, overlappingRect)).toBe(true);
        expect(hasMeaningfulOverlap(wrapperRect, {left: 0, top: 0, right: 0, bottom: 0})).toBe(false);

        const clean = evaluateWrapperGeometry({
            overflow: {scrollWidth: 960, clientWidth: 960},
            wrappers: [{id: 'w-0', ownerKey: 'tweet-1', rect: wrapperRect, clipAncestors: []}],
            peers: [
                {id: 'p-touch', selector: '#time', ownerKey: 'time', rect: touchingRect, isAncestorOfWrapper: false, isDescendantOfWrapper: false},
                {id: 'p-ancestor', selector: 'article', ownerKey: 'article', rect: {left: 80, top: 150, right: 600, bottom: 400}, isAncestorOfWrapper: true, isDescendantOfWrapper: false},
                {id: 'p-same-owner', selector: '#tweet-1', ownerKey: 'tweet-1', rect: overlappingRect, isAncestorOfWrapper: false, isDescendantOfWrapper: false},
            ],
            nestedWrapperCount: 0,
            duplicateOwnerCount: 0,
        });
        expect(clean.ok).toBe(true);
        expect(clean.overlaps).toEqual([]);

        const collided = evaluateWrapperGeometry({
            overflow: {scrollWidth: 960, clientWidth: 960},
            wrappers: [{id: 'w-0', ownerKey: 'tweet-1', rect: wrapperRect, clipAncestors: []}],
            peers: [
                {id: 'p-meta', selector: '#x-protected-user-main', ownerKey: 'meta', rect: overlappingRect, isAncestorOfWrapper: false, isDescendantOfWrapper: false},
            ],
            nestedWrapperCount: 0,
            duplicateOwnerCount: 0,
        });
        expect(collided.ok).toBe(false);
        expect(collided.overlaps).toHaveLength(1);
        expect(collided.overlaps[0]).toMatchObject({wrapperId: 'w-0', peerId: 'p-meta', overlapWidth: 200, overlapHeight: 30});
        expect(collided.violations).toContain('sibling-or-metadata-overlap:1');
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
        // clipY=false 时纵向超出不计入裁剪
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

    it('gates site visual results on both viewport checks and zero extension runtime errors', () => {
        const passed = evaluateCoreSiteVisualResult({
            runtimeErrors: [],
            viewports: [
                {name: 'desktop', geometry: {ok: true, violations: []}, cycle: {ok: true, violations: []}},
                {name: 'narrow', geometry: {ok: true, violations: []}, cycle: {ok: true, violations: []}},
            ],
        });
        expect(passed.ok).toBe(true);

        const failed = evaluateCoreSiteVisualResult({
            runtimeErrors: [{source: 'console', message: '[FluentRead] unexpected error'}],
            viewports: [
                {name: 'desktop', geometry: {ok: false, violations: ['horizontal-overflow:14px']}, cycle: {ok: true, violations: []}},
            ],
        });
        expect(failed.ok).toBe(false);
        expect(failed.violations).toEqual([
            'extension-runtime-errors:1',
            'desktop:horizontal-overflow:14px',
        ]);
    });
});

describe('core-sites baseline manifest, matrix profile, and CLI contracts', () => {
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

    it('parses visual baseline CLI flags and requires --allow-network for --live opt-in', () => {
        expect(parseArgs(['--list']).list).toBe(true);
        expect(parseArgs(['--sites', 'x,arxiv']).sites).toEqual(['x', 'arxiv']);
        expect(selectTargetSites(['x', 'arxiv']).map((s: {id: string}) => s.id)).toEqual(['x', 'arxiv']);
        expect(() => selectTargetSites(['nonexistent'])).toThrow(/未知核心站点/);
        expect(() => parseArgs(['--live'])).toThrow(/--allow-network/);
        expect(parseArgs(['--live', '--allow-network'])).toMatchObject({live: true, allowNetwork: true});
    });
});
