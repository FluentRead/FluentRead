/**
 * @file src/platform/browser/nativeBrowser.ts
 * 文件职责：为轻量启动门控与低开销热路径提供零依赖的浏览器扩展 API 对象读取辅助。
 * 主要内容：优先返回标准 `globalThis.browser`（Firefox / Safari / userscript 别名 / polyfill 测试环境），缺失时回退至原生 Promise 化的 `globalThis.chrome`（Chrome / Edge MV3），无扩展宿主时返回 undefined。
 * 模块边界：仅做宿主对象探测，不静态导入 `webextension-polyfill`，不包装监听或修改全局对象。
 */

/** 按标准优先顺序读取原生扩展 API 命名空间（`browser` > `chrome`），避免为轻量探测引入 polyfill。 */
export function getNativeBrowser<T = unknown>(): T | undefined {
    const scope = globalThis as {browser?: unknown; chrome?: unknown};
    if (scope.browser !== undefined) return scope.browser as T;
    if (scope.chrome !== undefined) return scope.chrome as T;
    return undefined;
}
