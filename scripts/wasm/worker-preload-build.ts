/**
 * @file scripts/wasm/worker-preload-build.ts
 * 文件职责：为合并了模块 Worker 与扩展 UI 页面的构建组提供双环境安全的 `__vitePreload` 虚拟实现，既消除 Vite 默认 preload-helper 在 Worker 内访问 `window.dispatchEvent` 导致的崩溃，又在拥有 DOM 的扩展页面中按需加载异步分块 CSS 并并行预加载 JS 模块。
 * 主要内容：导出常量 `WORKER_PRELOAD_HELPER_ID`、`WORKER_SAFE_PRELOAD_HELPER_CODE` 与 `workerPreloadBuildPlugin()`，在 `enforce: 'pre'` 阶段拦截 `\0vite/preload-helper.js`（及无前缀形式）；在无 `document` 的 Worker/Service Worker 环境直接透传执行 `baseModule()`，在扩展页面 DOM 环境中为 `deps` 里的 `.css` 依赖去重注入 `<link rel="stylesheet">` 并并行等待加载完成，同时为 `.js` 依赖去重注入非阻塞 `<link rel="modulepreload" crossorigin>` 以消除深层静态 ESM 瀑布。
 * 模块边界：纯构建期 Vite/Rolldown 插件，仅处理 Vite 预加载帮助器虚拟模块；零 `window` 引用，不触碰内容脚本或业务运行时状态。
 */
import type {Plugin} from 'vite';

export const WORKER_PRELOAD_HELPER_ID = '\0vite/preload-helper.js';
const UNPREFIXED_PRELOAD_HELPER_ID = 'vite/preload-helper.js';

export const WORKER_SAFE_PRELOAD_HELPER_CODE = [
    'const seen = new Set();',
    'export const __vitePreload = (baseModule, deps) => {',
    '  if (!deps || deps.length === 0 || typeof document === "undefined" || !document.head) {',
    '    return baseModule();',
    '  }',
    '  const tasks = [];',
    '  for (const dep of deps) {',
    '    if (typeof dep !== "string") continue;',
    '    const isCss = dep.endsWith(".css");',
    '    const isJs = !isCss && dep.endsWith(".js");',
    '    if (!isCss && !isJs) continue;',
    '    const href = dep.startsWith("/") || /^[a-z]+:/i.test(dep) ? dep : "/" + dep;',
    '    if (seen.has(href)) continue;',
    '    seen.add(href);',
    '    const rel = isCss ? "stylesheet" : "modulepreload";',
    '    const links = document.head.querySelectorAll("link[rel=" + rel + "]");',
    '    let exists = false;',
    '    for (let i = 0; i < links.length; i += 1) {',
    '      const current = links[i].getAttribute("href");',
    '      if (current === href || current === dep) { exists = true; break; }',
    '    }',
    '    if (exists) continue;',
    '    const link = document.createElement("link");',
    '    link.rel = rel;',
    '    if (isJs) link.crossOrigin = "";',
    '    link.href = href;',
    '    if (isCss) {',
    '      tasks.push(new Promise((resolve) => {',
    '        link.addEventListener("load", () => resolve(), {once: true});',
    '        link.addEventListener("error", () => { seen.delete(href); resolve(); }, {once: true});',
    '      }));',
    '    }',
    '    document.head.appendChild(link);',
    '  }',
    '  if (tasks.length === 0) return baseModule();',
    '  return Promise.all([baseModule(), ...tasks]).then((results) => results[0]);',
    '};',
    '',
].join('\n');

function isPreloadHelperId(id: string): boolean {
    return id === WORKER_PRELOAD_HELPER_ID || id === UNPREFIXED_PRELOAD_HELPER_ID;
}

/** 拦截 Vite 默认 preload-helper，输出零 `window` 引用的 Worker + 扩展页面双安全实现。 */
export function workerPreloadBuildPlugin(): Plugin {
    return {
        name: 'fluentread-worker-preload',
        enforce: 'pre',
        resolveId(source) {
            if (isPreloadHelperId(source)) return WORKER_PRELOAD_HELPER_ID;
            return null;
        },
        load(id) {
            if (isPreloadHelperId(id)) return WORKER_SAFE_PRELOAD_HELPER_CODE;
            return null;
        },
    };
}
