/**
 * @file scripts/site-translation/visual-baseline-checks.cjs
 * 文件职责：为核心站点（X、GitHub、YouTube、arXiv）视觉与几何回归基线提供可复用的纯几何校验、溢出检测、遮挡判定、裁剪判定、翻译恢复幂等及运行时错误门禁逻辑。
 * 主要内容：实现矩形重叠面积计算、横向溢出检测、兄弟/元数据节点 `getBoundingClientRect` 重叠检测、`overflow:hidden|clip` 祖先裁剪检测、译文包装唯一性与零嵌套校验、浏览器内快照采集函数及综合结果门禁判定。
 * 模块边界：仅包含纯几何/契约校验与页面求值快照函数，不直接启动浏览器进程或发起网络请求；浏览器生命周期与截图落盘由 `scripts/run-core-site-visual-baseline.cjs` 编排。
 */
'use strict';

const DEFAULT_OVERFLOW_TOLERANCE_PX = 2;
const DEFAULT_OVERLAP_TOLERANCE_PX = 2;
const DEFAULT_CLIP_TOLERANCE_PX = 2;

function isValidRect(rect) {
  return Boolean(
    rect
    && Number.isFinite(rect.left)
    && Number.isFinite(rect.top)
    && Number.isFinite(rect.right)
    && Number.isFinite(rect.bottom)
    && rect.right > rect.left
    && rect.bottom > rect.top,
  );
}

/** 计算两个轴对齐矩形的相交宽度、高度与面积。 */
function computeRectIntersection(a, b) {
  if (!isValidRect(a) || !isValidRect(b)) {
    return {width: 0, height: 0, area: 0};
  }
  const width = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const height = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return {width, height, area: width * height};
}

/** 判定两个矩形是否存在超出像素容差的有意义视觉重叠。 */
function hasMeaningfulOverlap(a, b, tolerancePx = DEFAULT_OVERLAP_TOLERANCE_PX) {
  const {width, height, area} = computeRectIntersection(a, b);
  return width > tolerancePx && height > tolerancePx && area > tolerancePx * tolerancePx;
}

/** 判定视口是否存在横向溢出。 */
function evaluateHorizontalOverflow(metrics, tolerancePx = DEFAULT_OVERFLOW_TOLERANCE_PX) {
  const scrollWidth = Number(metrics?.scrollWidth) || 0;
  const clientWidth = Number(metrics?.clientWidth) || 0;
  const overflowPx = Math.max(0, scrollWidth - clientWidth);
  return {
    ok: overflowPx <= tolerancePx,
    overflowPx,
    scrollWidth,
    clientWidth,
    tolerancePx,
  };
}

/**
 * 校验单次快照中的译文包装几何完整性：
 * 1) 无横向溢出；
 * 2) 无与兄弟/受保护元数据节点的视觉重叠；
 * 3) 无在 `overflow: hidden | clip` 祖先中被裁剪的译文包装；
 * 4) 无嵌套包装或同一宿主重复包装。
 */
function evaluateWrapperGeometry(snapshot, options = {}) {
  const overflowTolerancePx = options.overflowTolerancePx ?? DEFAULT_OVERFLOW_TOLERANCE_PX;
  const overlapTolerancePx = options.overlapTolerancePx ?? DEFAULT_OVERLAP_TOLERANCE_PX;
  const clipTolerancePx = options.clipTolerancePx ?? DEFAULT_CLIP_TOLERANCE_PX;

  const overflow = evaluateHorizontalOverflow(snapshot?.overflow, overflowTolerancePx);
  const wrappers = Array.isArray(snapshot?.wrappers) ? snapshot.wrappers : [];
  const peers = Array.isArray(snapshot?.peers) ? snapshot.peers : [];
  const overlaps = [];
  const clippedWrappers = [];

  for (const wrapper of wrappers) {
    if (!isValidRect(wrapper.rect)) continue;

    for (const peer of peers) {
      if (!isValidRect(peer.rect)) continue;
      if (wrapper.ownerKey && peer.ownerKey && wrapper.ownerKey === peer.ownerKey) continue;
      if (peer.isAncestorOfWrapper || peer.isDescendantOfWrapper) continue;
      if (hasMeaningfulOverlap(wrapper.rect, peer.rect, overlapTolerancePx)) {
        const intersection = computeRectIntersection(wrapper.rect, peer.rect);
        overlaps.push({
          wrapperId: wrapper.id,
          peerId: peer.id,
          peerSelector: peer.selector || null,
          overlapWidth: Number(intersection.width.toFixed(1)),
          overlapHeight: Number(intersection.height.toFixed(1)),
        });
      }
    }

    const clipAncestors = Array.isArray(wrapper.clipAncestors) ? wrapper.clipAncestors : [];
    for (const ancestor of clipAncestors) {
      if (!isValidRect(ancestor.rect)) continue;
      const clippedLeft = ancestor.clipX ? Math.max(0, ancestor.rect.left - wrapper.rect.left) : 0;
      const clippedRight = ancestor.clipX ? Math.max(0, wrapper.rect.right - ancestor.rect.right) : 0;
      const clippedTop = ancestor.clipY ? Math.max(0, ancestor.rect.top - wrapper.rect.top) : 0;
      const clippedBottom = ancestor.clipY ? Math.max(0, wrapper.rect.bottom - ancestor.rect.bottom) : 0;
      const maxClipPx = Math.max(clippedLeft, clippedRight, clippedTop, clippedBottom);
      if (maxClipPx > clipTolerancePx) {
        clippedWrappers.push({
          wrapperId: wrapper.id,
          ancestorSelector: ancestor.selector || null,
          overflowX: ancestor.overflowX || null,
          overflowY: ancestor.overflowY || null,
          clippedPx: {
            left: Number(clippedLeft.toFixed(1)),
            right: Number(clippedRight.toFixed(1)),
            top: Number(clippedTop.toFixed(1)),
            bottom: Number(clippedBottom.toFixed(1)),
          },
        });
      }
    }
  }

  const nestedWrapperCount = Number(snapshot?.nestedWrapperCount) || 0;
  const duplicateOwnerCount = Number(snapshot?.duplicateOwnerCount) || 0;
  const violations = [];
  if (!overflow.ok) {
    violations.push(`horizontal-overflow:${overflow.overflowPx}px`);
  }
  if (overlaps.length > 0) {
    violations.push(`sibling-or-metadata-overlap:${overlaps.length}`);
  }
  if (clippedWrappers.length > 0) {
    violations.push(`clipped-wrappers:${clippedWrappers.length}`);
  }
  if (nestedWrapperCount > 0) {
    violations.push(`nested-wrappers:${nestedWrapperCount}`);
  }
  if (duplicateOwnerCount > 0) {
    violations.push(`duplicate-owner-wrappers:${duplicateOwnerCount}`);
  }

  return {
    ok: violations.length === 0,
    overflow,
    overlaps,
    clippedWrappers,
    nestedWrapperCount,
    duplicateOwnerCount,
    wrapperCount: wrappers.length,
    violations,
  };
}

/** 校验翻译 → 恢复 → 重译完整周期的包装唯一性与受保护子树外层 HTML 哈希不变性。 */
function evaluateCycleUniqueness({before, afterFirstTranslate, afterRestore, afterRetranslate, minWrappers = 1}) {
  const violations = [];
  const firstCount = Number(afterFirstTranslate?.wrapperCount) || 0;
  const restoreCount = Number(afterRestore?.wrapperCount) || 0;
  const secondCount = Number(afterRetranslate?.wrapperCount) || 0;

  if (firstCount < minWrappers) {
    violations.push(`first-translate-wrapper-count-low:${firstCount}<${minWrappers}`);
  }
  if (restoreCount !== 0) {
    violations.push(`restore-left-wrappers:${restoreCount}`);
  }
  if (secondCount !== firstCount) {
    violations.push(`retranslate-wrapper-drift:${secondCount}!=${firstCount}`);
  }
  if ((Number(afterFirstTranslate?.nestedWrapperCount) || 0) > 0 || (Number(afterRetranslate?.nestedWrapperCount) || 0) > 0) {
    violations.push('nested-wrappers-detected');
  }
  if ((Number(afterFirstTranslate?.duplicateOwnerCount) || 0) > 0 || (Number(afterRetranslate?.duplicateOwnerCount) || 0) > 0) {
    violations.push('duplicate-owner-wrappers-detected');
  }

  const baseHashes = before?.protectedHashes || {};
  for (const [phaseName, phaseSnapshot] of [
    ['afterFirstTranslate', afterFirstTranslate],
    ['afterRestore', afterRestore],
    ['afterRetranslate', afterRetranslate],
  ]) {
    const phaseHashes = phaseSnapshot?.protectedHashes || {};
    for (const [selector, expectedHash] of Object.entries(baseHashes)) {
      if (phaseHashes[selector] !== expectedHash) {
        violations.push(`protected-html-mutated:${phaseName}:${selector}`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    firstCount,
    restoreCount,
    secondCount,
    violations,
  };
}

/** 综合判定单个核心站点（含多视口与运行时诊断错误计数）的回归通过状态。 */
function evaluateCoreSiteVisualResult(siteResult) {
  const violations = [];
  const runtimeErrors = Array.isArray(siteResult?.runtimeErrors) ? siteResult.runtimeErrors : [];
  if (runtimeErrors.length > 0) {
    violations.push(`extension-runtime-errors:${runtimeErrors.length}`);
  }

  const viewports = Array.isArray(siteResult?.viewports) ? siteResult.viewports : [];
  if (viewports.length === 0) {
    violations.push('missing-viewport-evidence');
  }
  for (const vp of viewports) {
    if (!vp.geometry?.ok) {
      for (const reason of vp.geometry?.violations || ['geometry-failed']) {
        violations.push(`${vp.name}:${reason}`);
      }
    }
    if (vp.cycle && !vp.cycle.ok) {
      for (const reason of vp.cycle.violations || ['cycle-failed']) {
        violations.push(`${vp.name}:${reason}`);
      }
    }
  }

  return {
    ok: violations.length === 0,
    violations,
  };
}

/**
 * 浏览器页面内执行的快照采集函数（供 `page.evaluate(collectVisualGeometrySnapshotInPage, config)` 调用）。
 * 采集横向溢出、所有译文包装矩形、受保护与兄弟元数据节点矩形、`overflow: hidden | clip` 祖先裁剪框及受保护子树哈希。
 */
function collectVisualGeometrySnapshotInPage(config) {
  const wrapperSelector = config?.wrapperSelector || '.fluent-read-bilingual-content';
  const protectedSelectors = Array.isArray(config?.protectedSelectors) ? config.protectedSelectors : [];

  const toRect = (el) => {
    const r = el.getBoundingClientRect();
    return {left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height};
  };

  const describeElement = (el) => {
    if (!el || !el.tagName) return 'unknown';
    const id = el.id ? `#${el.id}` : '';
    const testId = el.getAttribute?.('data-testid') ? `[data-testid="${el.getAttribute('data-testid')}"]` : '';
    return `${el.tagName.toLowerCase()}${id}${testId}`;
  };

  const hashString = (input) => {
    let hash = 2166136261;
    for (let i = 0; i < input.length; i += 1) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  };

  const wrappers = [...document.querySelectorAll(wrapperSelector)];
  let nestedWrapperCount = 0;
  const ownerCounts = new Map();
  const wrapperRecords = [];

  for (let idx = 0; idx < wrappers.length; idx += 1) {
    const wrapper = wrappers[idx];
    if (wrapper.parentElement?.closest(wrapperSelector)) {
      nestedWrapperCount += 1;
    }
    const owner = wrapper.parentElement || document.body;
    const ownerKey = owner ? (owner.id || describeElement(owner) + ':' + [...(owner.parentElement?.children || [])].indexOf(owner)) : `orphan-${idx}`;
    ownerCounts.set(ownerKey, (ownerCounts.get(ownerKey) || 0) + 1);

    const clipAncestors = [];
    let current = wrapper.parentElement;
    while (current && current !== document.documentElement) {
      const style = window.getComputedStyle(current);
      const clipX = style.overflowX === 'hidden' || style.overflowX === 'clip';
      const clipY = style.overflowY === 'hidden' || style.overflowY === 'clip';
      if (clipX || clipY) {
        clipAncestors.push({
          selector: describeElement(current),
          overflowX: style.overflowX,
          overflowY: style.overflowY,
          clipX,
          clipY,
          rect: toRect(current),
        });
      }
      current = current.parentElement;
    }

    wrapperRecords.push({
      id: `wrapper-${idx}`,
      ownerKey,
      rect: toRect(wrapper),
      clipAncestors,
    });
  }

  let duplicateOwnerCount = 0;
  for (const count of ownerCounts.values()) {
    if (count > 1) duplicateOwnerCount += count - 1;
  }

  const protectedHashes = {};
  const peers = [];
  let peerIndex = 0;
  for (const selector of protectedSelectors) {
    const el = document.querySelector(selector);
    if (!el) {
      protectedHashes[selector] = null;
      continue;
    }
    protectedHashes[selector] = hashString(el.outerHTML);
    const style = window.getComputedStyle(el);
    if (style.display !== 'none' && style.visibility !== 'hidden') {
      const containsAnyWrapper = wrappers.some((w) => el.contains(w));
      const insideAnyWrapper = wrappers.some((w) => w.contains(el));
      peers.push({
        id: `peer-${peerIndex++}`,
        selector,
        ownerKey: el.id || selector,
        rect: toRect(el),
        isAncestorOfWrapper: containsAnyWrapper,
        isDescendantOfWrapper: insideAnyWrapper,
      });
    }
  }

  return {
    viewport: {width: window.innerWidth, height: window.innerHeight},
    overflow: {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    },
    wrappers: wrapperRecords,
    peers,
    nestedWrapperCount,
    duplicateOwnerCount,
    protectedHashes,
  };
}

module.exports = {
  DEFAULT_OVERFLOW_TOLERANCE_PX,
  DEFAULT_OVERLAP_TOLERANCE_PX,
  DEFAULT_CLIP_TOLERANCE_PX,
  computeRectIntersection,
  hasMeaningfulOverlap,
  evaluateHorizontalOverflow,
  evaluateWrapperGeometry,
  evaluateCycleUniqueness,
  evaluateCoreSiteVisualResult,
  collectVisualGeometrySnapshotInPage,
};
