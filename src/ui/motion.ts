/**
 * @file src/ui/motion.ts
 * 文件职责：为 FluentRead 提供零依赖、可中断的 GPU/WAAPI 动效运行时原语，统一减少动效判定、弹簧数值过渡、主题切换圆形视图扩散与镜面聚光指针跟踪。
 * 主要内容：导出 isReducedMotionActive（兼容系统偏好、文档根节点与 Shadow DOM 宿主属性）、animateSpringNumber（单 rAF 循环与即时落点降级）、triggerThemeViewTransition（基于 View Transitions API 的圆形揭示与无副作用回退）、createMagicSpotlightController 与 Vue 组合式封装 useMagicSpotlight。
 * 模块边界：仅操作传入的目标元素与标准浏览器动效 API，不依赖第三方动画库、不修改业务配置或存储，也不在 document 上注册任何滚轮监听；所有控制器均返回显式释放函数避免泄漏。
 */

import { onScopeDispose, toRaw, watch, type Ref } from 'vue';

export interface AnimateSpringNumberOptions {
  from: number;
  to: number;
  durationMs?: number;
  onUpdate: (value: number) => void;
  onDone?: () => void;
  target?: Element | null;
}

export interface ThemeViewTransitionOptions {
  update: () => void | Promise<void>;
  origin?: { x: number; y: number } | null;
  sourceEl?: Element | null;
  durationMs?: number;
}

export interface MagicSpotlightController {
  dispose: () => void;
}

interface ViewTransitionLike {
  ready: Promise<void>;
  finished: Promise<void>;
}

type DocumentWithViewTransition = Document & {
  startViewTransition?: (callback: () => void | Promise<void>) => ViewTransitionLike;
};

const DEFAULT_NUMBER_DURATION_MS = 420;
const DEFAULT_THEME_REVEAL_DURATION_MS = 420;
const SPRING_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

function hasReducedMotionAttrInTree(target: Element): boolean {
  let current: Element | null = target;
  while (current) {
    if (
      current.getAttribute('data-reduced-motion') === 'true' ||
      current.closest('[data-reduced-motion="true"]')
    ) {
      return true;
    }
    const root = current.getRootNode();
    if ('host' in root && root.host instanceof Element) {
      current = root.host;
      continue;
    }
    break;
  }
  return false;
}

/**
 * Checks whether reduced motion is active via media query, `:root[data-reduced-motion="true"]`,
 * or an enclosing Shadow DOM host carrying `data-reduced-motion="true"`.
 */
export function isReducedMotionActive(target?: Element | null): boolean {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return true;
    }
  }
  if (typeof document !== 'undefined' && document.documentElement.getAttribute('data-reduced-motion') === 'true') {
    return true;
  }
  if (target && hasReducedMotionAttrInTree(target)) {
    return true;
  }
  return false;
}

function isCoarsePointer(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(any-pointer: coarse)').matches
  );
}

function springEaseOut(progress: number): number {
  const inverse = 1 - progress;
  return 1 - inverse * inverse * inverse;
}

/**
 * Animates a numeric value with a single rAF spring ease-out loop.
 * Snaps immediately when reduced motion is enabled, duration is non-positive, or values match.
 */
export function animateSpringNumber(options: AnimateSpringNumberOptions): () => void {
  const durationMs = options.durationMs ?? DEFAULT_NUMBER_DURATION_MS;
  const { from, to, onUpdate, onDone, target } = options;

  if (
    isReducedMotionActive(target) ||
    durationMs <= 0 ||
    from === to ||
    typeof requestAnimationFrame !== 'function'
  ) {
    onUpdate(to);
    onDone?.();
    return () => undefined;
  }

  let frameId: number | null = null;
  let cancelled = false;
  let startTime: number | null = null;

  const tick = (now: number) => {
    if (cancelled) return;
    if (startTime === null) startTime = now;
    const elapsed = Math.max(0, now - startTime);
    const rawProgress = Math.min(1, elapsed / durationMs);
    if (rawProgress >= 1) {
      frameId = null;
      onUpdate(to);
      onDone?.();
      return;
    }
    onUpdate(from + (to - from) * springEaseOut(rawProgress));
    frameId = requestAnimationFrame(tick);
  };

  frameId = requestAnimationFrame(tick);

  return () => {
    cancelled = true;
    if (frameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frameId);
      frameId = null;
    }
  };
}

function resolveRevealOrigin(options: ThemeViewTransitionOptions): { x: number; y: number } {
  if (options.origin) return options.origin;
  if (options.sourceEl) {
    const rect = options.sourceEl.getBoundingClientRect();
    return {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };
  }
  return {
    x: window.innerWidth / 2,
    y: window.innerHeight / 2,
  };
}

/**
 * Runs a theme update inside a circular View Transitions reveal when supported and motion is allowed.
 * Falls back cleanly to calling `update()` directly on unsupported browsers or reduced motion.
 */
export async function triggerThemeViewTransition(options: ThemeViewTransitionOptions): Promise<void> {
  const doc = typeof document !== 'undefined' ? (document as DocumentWithViewTransition) : undefined;
  if (!doc || typeof doc.startViewTransition !== 'function' || isReducedMotionActive(options.sourceEl)) {
    await options.update();
    return;
  }

  const origin = resolveRevealOrigin(options);
  const maxX = Math.max(origin.x, window.innerWidth - origin.x);
  const maxY = Math.max(origin.y, window.innerHeight - origin.y);
  const endRadius = Math.hypot(maxX, maxY);
  const durationMs = options.durationMs ?? DEFAULT_THEME_REVEAL_DURATION_MS;

  const transition = doc.startViewTransition(async () => {
    await options.update();
  });

  try {
    await transition.ready;
    if (typeof doc.documentElement.animate === 'function') {
      doc.documentElement.animate(
        {
          clipPath: [
            `circle(0px at ${origin.x}px ${origin.y}px)`,
            `circle(${endRadius}px at ${origin.x}px ${origin.y}px)`,
          ],
        },
        {
          duration: durationMs,
          easing: SPRING_EASE,
          pseudoElement: '::view-transition-new(root)',
        },
      );
    }
  } catch {
    // View transition was skipped or aborted by the browser; the update callback already executed.
  }

  try {
    await transition.finished;
  } catch {
    // Ignore aborted transition rejection after state update has committed.
  }
}

/**
 * Attaches single-rAF coalesced pointer tracking to update `--fr-spot-x`, `--fr-spot-y`,
 * and `data-spot-active` on `.fr-magic-card` surfaces. Skips on coarse pointers or reduced motion.
 */
export function createMagicSpotlightController(el: HTMLElement): MagicSpotlightController {
  if (isCoarsePointer()) {
    return { dispose: () => undefined };
  }

  let frameId: number | null = null;
  let pendingX = 0;
  let pendingY = 0;

  const flush = () => {
    frameId = null;
    const rect = el.getBoundingClientRect();
    el.style.setProperty('--fr-spot-x', `${Math.round(pendingX - rect.left)}px`);
    el.style.setProperty('--fr-spot-y', `${Math.round(pendingY - rect.top)}px`);
    el.setAttribute('data-spot-active', 'true');
  };

  const clear = () => {
    if (frameId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(frameId);
      frameId = null;
    }
    el.removeAttribute('data-spot-active');
  };

  const onPointerMove = (event: PointerEvent) => {
    if (isReducedMotionActive(el)) {
      clear();
      return;
    }
    pendingX = event.clientX;
    pendingY = event.clientY;
    if (typeof requestAnimationFrame !== 'function') {
      flush();
      return;
    }
    if (frameId === null) {
      frameId = requestAnimationFrame(flush);
    }
  };

  el.addEventListener('pointermove', onPointerMove, { passive: true });
  el.addEventListener('pointerleave', clear, { passive: true });

  return {
    dispose: () => {
      clear();
      el.removeEventListener('pointermove', onPointerMove);
      el.removeEventListener('pointerleave', clear);
    },
  };
}

/**
 * Vue composable wrapping `createMagicSpotlightController` with automatic mount, ref swap, and scope cleanup.
 */
export function useMagicSpotlight(elRef: Ref<HTMLElement | null | undefined>): void {
  let controller: MagicSpotlightController | null = null;

  const detach = () => {
    controller?.dispose();
    controller = null;
  };

  watch(
    elRef,
    (el) => {
      detach();
      if (el) {
        controller = createMagicSpotlightController(toRaw(el));
      }
    },
    { immediate: true, flush: 'post' },
  );

  onScopeDispose(detach);
}
