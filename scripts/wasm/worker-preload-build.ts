/**
 * @file scripts/wasm/worker-preload-build.ts
 * 文件职责：为扩展模块 Worker 构建提供无 DOM 依赖的最小 `__vitePreload` 虚拟实现，消除 Vite 默认 preload-helper 在 Worker 内访问 `window.dispatchEvent` 或 `document` 导致的崩溃。
 * 主要内容：导出常量 `WORKER_PRELOAD_HELPER_ID` 与 `workerPreloadBuildPlugin()`，在 `enforce: 'pre'` 阶段拦截 `\0vite/preload-helper.js`（及无前缀形式），返回仅透传执行 `baseModule()` 的 Worker 安全帮助函数。
 * 模块边界：纯构建期 Vite/Rolldown 插件，仅用于独立模块 Worker（`unlisted-script`）构建；不修改扩展页面或内容脚本的预加载逻辑，也不引入任何运行时全局状态。
 */
import type {Plugin} from 'vite';

export const WORKER_PRELOAD_HELPER_ID = '\0vite/preload-helper.js';
const UNPREFIXED_PRELOAD_HELPER_ID = 'vite/preload-helper.js';
export const WORKER_SAFE_PRELOAD_HELPER_CODE = 'export const __vitePreload = (baseModule) => baseModule();\n';

function isPreloadHelperId(id: string): boolean {
    return id === WORKER_PRELOAD_HELPER_ID || id === UNPREFIXED_PRELOAD_HELPER_ID;
}

/** 拦截 Vite 默认 preload-helper，输出零 `window`/`document` 引用的模块 Worker 安全实现。 */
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
