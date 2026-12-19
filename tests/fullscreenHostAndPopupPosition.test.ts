import {describe, expect, it} from 'vitest';
import {parseHTML} from 'linkedom';
import {
    createFullscreenHostController,
    isDocumentFullscreen,
    isFullscreenReparentTarget,
} from '@/src/features/selection-translation/content/fullscreenHost';
import {
    calculateSelectionPopupPosition,
    type SelectionRect,
} from '@/src/features/selection-translation/domain/popupPosition';

function rect(left: number, top: number, width: number, height: number): SelectionRect {
    return {left, top, right: left + width, bottom: top + height, width, height};
}

describe('fullscreenHost reparenting & focus guard', () => {
    it('识别全屏状态与可承载子节点的全屏容器（排除 iframe/video/canvas/断连节点）', () => {
        const {document} = parseHTML('<html><body><div id="player"></div><iframe id="frame"></iframe><video id="vid"></video><canvas id="cv"></canvas></body></html>');
        const player = document.getElementById('player')!;
        const frame = document.getElementById('frame')!;
        const vid = document.getElementById('vid')!;
        const cv = document.getElementById('cv')!;
        const detached = document.createElement('div');

        expect(isDocumentFullscreen(null)).toBe(false);
        expect(isDocumentFullscreen(document)).toBe(false);
        expect(isFullscreenReparentTarget(null)).toBe(false);
        expect(isFullscreenReparentTarget(detached)).toBe(false);
        expect(isFullscreenReparentTarget(frame)).toBe(false);
        expect(isFullscreenReparentTarget(vid)).toBe(false);
        expect(isFullscreenReparentTarget(cv)).toBe(false);
        expect(isFullscreenReparentTarget(player)).toBe(true);

        Object.defineProperty(document, 'webkitFullscreenElement', {value: player, configurable: true});
        expect(isDocumentFullscreen(document)).toBe(true);
    });

    it('监听 fullscreenchange 将 host 迁入全屏容器，退出后迁回原位并在 dispose 清理', () => {
        const {document, Event: LinkedomEvent} = parseHTML('<html><body><div id="origin"><div id="host"></div><span id="after"></span></div><div id="player"></div><iframe id="frame"></iframe></body></html>');
        const origin = document.getElementById('origin')!;
        const host = document.getElementById('host') as unknown as HTMLElement;
        const after = document.getElementById('after')!;
        const player = document.getElementById('player')!;
        const frame = document.getElementById('frame')!;

        expect(createFullscreenHostController({} as HTMLElement)).toBeNull();

        let currentFs: Element | null = null;
        Object.defineProperty(document, 'fullscreenElement', {get: () => currentFs, configurable: true});

        const controller = createFullscreenHostController(host)!;
        expect(controller.isReparented()).toBe(false);

        // 进入容器全屏 -> host 迁入 player
        currentFs = player;
        document.dispatchEvent(new LinkedomEvent('fullscreenchange'));
        expect(controller.isReparented()).toBe(true);
        expect(host.parentNode).toBe(player);
        // 幂等 sync
        expect(controller.sync()).toBe(true);

        // 切到 iframe 全屏 -> 不可挂载子节点，恢复到原父节点和原兄弟节点前
        currentFs = frame;
        document.dispatchEvent(new LinkedomEvent('fullscreenchange'));
        expect(controller.isReparented()).toBe(false);
        expect(host.parentNode).toBe(origin);
        expect(host.nextSibling).toBe(after);

        // 自身或子元素全屏时不重挂载到自己内部
        currentFs = host;
        expect(controller.sync()).toBe(false);

        // 再次进入全屏后，如果原父节点被移除，退出时回退到 document.body
        currentFs = player;
        document.dispatchEvent(new LinkedomEvent('webkitfullscreenchange'));
        expect(host.parentNode).toBe(player);
        origin.remove();
        currentFs = null;
        document.dispatchEvent(new LinkedomEvent('fullscreenchange'));
        expect(host.parentNode).toBe(document.body);

        // 若 host 已被其他控制器（如 modal dialog）迁走，退出全屏不强行拉回
        currentFs = player;
        controller.sync();
        const other = document.createElement('div');
        document.body.appendChild(other);
        other.appendChild(host);
        currentFs = null;
        controller.sync();
        expect(host.parentNode).toBe(other);

        // dispose 还原并停止响应后续 fullscreenchange；重复 dispose 安全
        currentFs = player;
        controller.sync();
        expect(host.parentNode).toBe(player);
        controller.dispose();
        controller.dispose();
        expect(controller.isReparented()).toBe(false);
        expect(controller.sync()).toBe(false);
        expect(host.parentNode).toBe(document.body);
    });

    it('原父节点与 body 均不可用时安全回退到 documentElement 或跳过', () => {
        const {document} = parseHTML('<html><body><div id="wrap"><div id="host"></div></div><div id="player"></div></body></html>');
        const wrap = document.getElementById('wrap')!;
        const host = document.getElementById('host') as unknown as HTMLElement;
        const player = document.getElementById('player')!;
        let currentFs: Element | null = player;
        Object.defineProperty(document, 'fullscreenElement', {get: () => currentFs, configurable: true});

        const controller = createFullscreenHostController(host)!;
        expect(host.parentNode).toBe(player);

        wrap.remove();
        Object.defineProperty(document, 'body', {value: null, configurable: true});
        currentFs = null;
        controller.sync();
        expect(host.parentNode).toBe(document.documentElement);

        // 无任何可连接父容器时安全返回
        currentFs = player;
        controller.sync();
        Object.defineProperty(document, 'documentElement', {value: null, configurable: true});
        currentFs = null;
        expect(() => controller.sync()).not.toThrow();
        controller.dispose();
    });
});

describe('multi-rect non-overlapping popup positioning', () => {
    it('上下空间正常且不遮挡多行矩形时保持标准定位', () => {
        const rects = [rect(100, 100, 200, 20), rect(100, 124, 180, 20)];
        const pos = calculateSelectionPopupPosition(
            rect(100, 100, 200, 44),
            {width: 240, height: 140},
            {width: 1000, height: 600},
            12,
            10,
            {avoidRects: rects},
        );
        expect(pos.placement).toBe('bottom');
        expect(pos.top).toBe(154);
        expect(pos.left).toBe(100);
    });

    it('多行选区占满纵向视口时，避让全部源文本矩形并放到右侧或左侧（遵守 visualViewport 偏移）', () => {
        // 源文本纵向占满 [30, 370]，视口高 400（offset top: 20, left: 10）
        const rects = [rect(80, 30, 180, 160), rect(80, 200, 180, 170)];
        const rightPos = calculateSelectionPopupPosition(
            rect(80, 30, 180, 340),
            {width: 220, height: 180},
            {width: 800, height: 400, left: 10, top: 20},
            12,
            10,
            {avoidRects: rects},
        );
        // 放到右侧：unionRight (260) + gap (10) = 270
        expect(rightPos.left).toBe(270);
        expect(rightPos.top).toBe(32);

        // 右侧空间不足时放到左侧
        const rightEdgeRects = [rect(520, 30, 240, 340)];
        const leftPos = calculateSelectionPopupPosition(
            rect(520, 30, 240, 340),
            {width: 220, height: 500},
            {width: 800, height: 400},
            12,
            10,
            {avoidRects: rightEdgeRects},
        );
        expect(leftPos.left).toBe(520 - 10 - 220);
        expect(leftPos.maxHeight).toBe(376);

        // 左右两侧也都不够宽时安全回退到上下避让结果
        const fullWidthRects = [rect(20, 30, 760, 340)];
        const fallback = calculateSelectionPopupPosition(
            rect(20, 30, 760, 340),
            {width: 300, height: 180},
            {width: 800, height: 400},
            12,
            10,
            {avoidRects: fullWidthRects},
        );
        expect(fallback.left).toBe(20);

        // 上方空间充足且不重叠 avoidRects（popup.bottom <= avoidRect.top）时直接保留上方定位
        const bottomSelection = rect(80, 320, 120, 24);
        const abovePos = calculateSelectionPopupPosition(
            bottomSelection,
            {width: 180, height: 80},
            {width: 800, height: 400},
            12,
            10,
            {avoidRects: [bottomSelection]},
        );
        expect(abovePos.placement).toBe('top');
        expect(abovePos.top + 80).toBeLessThanOrEqual(bottomSelection.top);
    });
});
